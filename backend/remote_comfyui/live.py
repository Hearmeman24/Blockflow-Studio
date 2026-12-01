"""Live progress from ComfyUI's WebSocket. It only ever updates what is shown:
polling decides how a job ends, so a socket that fails never fails a job.

- ``connect``: a bounded socket that follows no redirect, uses no proxy and
  logs nothing (the handshake holds the pod's address).
- ``Reader``: the stage a message of our prompt reports, or ``CHECK_NOW`` when
  the prompt may have ended. Everything else is ignored.
- ``Throttle``: at most two writes a second, and the last one of each stage.
"""
from __future__ import annotations

import json
import logging
import socket
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, Final, Literal, Protocol
from urllib.parse import urlsplit

from websockets.exceptions import ConnectionClosed, WebSocketException
from websockets.sync.client import connect as ws_connect

from backend.byok.http import USER_AGENT

OPEN_TIMEOUT_S = 10.0
CLOSE_TIMEOUT_S = 2.0
MAX_MESSAGE_BYTES = 8 * 1024 * 1024  # preview images come as binary messages
WRITE_INTERVAL_S = 0.5
MAX_PENDING_STAGES = 10
MAX_COUNT = 1_000_000

_silent = logging.getLogger("backend.remote_comfyui.live.socket")
_silent.disabled = True


# === socket =================================================================

class SocketClosed(Exception):
    """Could not be opened, or is closed. Never says why: the reason can hold the address."""


class SocketIdle(Exception):
    """Nothing arrived in time; the socket is still open."""


class LiveSocket(Protocol):
    def recv(self, timeout: float) -> str | bytes: ...
    def close(self) -> None: ...


class _Socket:
    def __init__(self, connection: Any) -> None:
        self._connection = connection.__enter__()

    def recv(self, timeout: float) -> str | bytes:
        try:
            return self._connection.recv(timeout)
        except TimeoutError:
            raise SocketIdle from None
        except (ConnectionClosed, OSError):
            raise SocketClosed from None

    def close(self) -> None:
        try:
            self._connection.__exit__(None, None, None)
        except (WebSocketException, OSError):
            pass


def connect(url: str) -> LiveSocket:
    """Raises ``SocketClosed`` when the socket cannot be opened.

    websockets follows redirects, also to other hosts, unless it is given a
    connected socket. With one it refuses them and looks for no proxy; it still
    does TLS itself, for the host in ``url``."""
    parts = urlsplit(url)
    port = parts.port or (443 if parts.scheme == "wss" else 80)
    try:
        raw = socket.create_connection((parts.hostname, port), timeout=OPEN_TIMEOUT_S)
    except OSError:
        raise SocketClosed from None
    raw.settimeout(None)
    try:
        return _Socket(ws_connect(
            url, sock=raw, proxy=None, compression=None, user_agent_header=USER_AGENT,
            open_timeout=OPEN_TIMEOUT_S, close_timeout=CLOSE_TIMEOUT_S, max_size=MAX_MESSAGE_BYTES, logger=_silent))
    except (WebSocketException, OSError, ValueError, EOFError):
        raw.close()
        raise SocketClosed from None


# === messages ===============================================================

@dataclass(frozen=True)
class Step:
    """One stage, with the count of its current step when ComfyUI gives one."""

    stage: str
    value: int | None = None
    total: int | None = None

    @property
    def message(self) -> str:
        return self.stage if self.total is None else f"{self.stage} {self.value}/{self.total}"

    @property
    def fraction(self) -> float | None:
        """Of this step only, never of the whole job."""
        return None if self.total is None or self.value is None else self.value / self.total


CHECK_NOW: Final = "check_now"
_ENDS = frozenset({"execution_success", "execution_error", "execution_interrupted"})


def _whole(value: Any) -> int | None:
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    return value if type(value) is int and 0 <= value <= MAX_COUNT else None


class Reader:
    """Reads messages in the order they arrive. After a reconnect some are
    missing or late, so a node that was passed never becomes current again."""

    def __init__(self, prompt_id: str, stages: Mapping[str, str]) -> None:
        self._prompt_id = prompt_id
        self._stages = stages
        self._passed: set[str] = set()
        self._node: str | None = None
        self._step: Step | None = None

    def read(self, message: str | bytes) -> Step | Literal["check_now"] | None:
        if not isinstance(message, str):
            return None  # a preview image
        try:
            doc = json.loads(message)
        except (ValueError, RecursionError):
            return None
        data = doc.get("data") if isinstance(doc, dict) else None
        if not isinstance(data, dict) or data.get("prompt_id") != self._prompt_id:
            return None
        kind = doc.get("type")
        if not isinstance(kind, str):
            return None
        if kind in _ENDS:
            return CHECK_NOW
        if kind == "executing":
            if data.get("node", "") is None:
                return CHECK_NOW
            node = self._known(data.get("node"), data.get("display_node"))
            return self._advance(node, None, None) if node else None
        if kind == "progress_state" and isinstance(data.get("nodes"), dict):
            return self._read_nodes(data["nodes"])
        return None

    def _known(self, node: Any, display: Any) -> str | None:
        """A node made while running reports the node of the graph it stands for."""
        for name in (display, node):
            if isinstance(name, str) and name in self._stages:
                return name
        return None

    def _read_nodes(self, nodes: dict[str, Any]) -> Step | None:
        current: tuple[str, dict[str, Any]] | None = None
        for node_id, info in nodes.items():
            if not isinstance(info, dict):
                continue
            node = self._known(node_id, info.get("display_node_id"))
            if node is None:
                continue
            if info.get("state") == "finished" and node == node_id:
                self._passed.add(node)
            elif info.get("state") == "running" and node not in self._passed:
                current = (node, info)  # the newest one is last
        if current is None:
            return None
        node, info = current
        value, total = _whole(info.get("value")), _whole(info.get("max"))
        if value is None or total is None or total <= 1 or value > total:  # 0 of 1 means "no count"
            value = total = None
        return self._advance(node, value, total)

    def _advance(self, node: str, value: int | None, total: int | None) -> Step | None:
        if node in self._passed:
            return None
        previous = self._step
        if node == self._node and previous is not None:
            if total is None:
                return None
            if total == previous.total and previous.value is not None and value is not None \
                    and 1 < value < previous.value:
                return None  # late; a new pass starts again at 0 or 1
        elif self._node is not None:
            self._passed.add(self._node)
        self._node = node
        step = Step(self._stages[node], value, total)
        self._step = step
        return None if step == previous else step


# === throttled writes =======================================================

class Throttle:
    """Keeps only the last step of each stage waiting, in order."""

    def __init__(self, write: Callable[[Step], None], clock: Callable[[], float]) -> None:
        self._write = write
        self._clock = clock
        self._pending: deque[Step] = deque(maxlen=MAX_PENDING_STAGES)
        self._written: Step | None = None
        self._written_at = float("-inf")

    def put(self, step: Step) -> None:
        if self._pending and self._pending[-1].stage == step.stage:
            self._pending[-1] = step
        else:
            self._pending.append(step)

    def flush(self) -> None:
        """Write the next waiting step if one may be written now."""
        self._skip_written()
        if self._pending and self._clock() - self._written_at >= WRITE_INTERVAL_S:
            self._write_next()

    def drain(self, sleep: Callable[[float], None]) -> None:
        """Write every waiting step, still at most two a second."""
        self._skip_written()
        while self._pending:
            wait = WRITE_INTERVAL_S - (self._clock() - self._written_at)
            if wait > 0:
                sleep(wait)
            self._write_next()
            self._skip_written()

    def _skip_written(self) -> None:
        while self._pending and self._pending[0] == self._written:
            self._pending.popleft()

    def _write_next(self) -> None:
        step = self._pending.popleft()
        self._write(step)
        self._written = step
        self._written_at = self._clock()
