"""A bounded HTTP client for one pod, on stdlib ``urllib``.

It asks only the saved origin, follows no redirect, ignores environment
proxies, and limits the time and size of every reply, plus the total time of a
whole check. Replies are untrusted. ``PodError`` messages are fixed texts, so
no URL, header or reply body reaches an error or a log. Tests replace the
transport.
"""
from __future__ import annotations

import http.client
import json
import re
import socket
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, NoReturn, Protocol

from backend.byok.http import USER_AGENT  # RunPod's proxy is behind Cloudflare too
from backend.remote_comfyui.connection import Pod

REQUEST_TIMEOUT_S = 10.0
CHECK_BUDGET_S = 45.0
MAX_REPLY_BYTES = 8 * 1024 * 1024
_CHUNK = 64 * 1024

# A request target: printable ASCII without spaces or "#", never "//host".
_PATH = re.compile(r"/(?!/)[!\"$-~]*")

ERROR_MESSAGES: Mapping[str, str] = {
    "timeout": "Can't connect: ComfyUI did not answer in time. Check that the pod is running, then try again.",
    "unreachable": "Can't connect to ComfyUI. Check that the pod is running and that ComfyUI has started, "
                   "then try again.",
    "redirect": "Can't connect: the pod's address redirects somewhere else, and BlockFlow does not follow it.",
    "too_large": "Can't connect: ComfyUI sent a reply that is too large.",
    "malformed": "Can't connect: the pod's reply is not the one ComfyUI sends. Check that the port is ComfyUI's.",
}
# Trouble reaching the pod, as opposed to one reply it sent.
CONNECTION_KINDS = frozenset({"timeout", "unreachable", "redirect"})


class PodError(Exception):
    def __init__(self, kind: str) -> None:
        super().__init__(ERROR_MESSAGES[kind])
        self.kind = kind
        self.message = ERROR_MESSAGES[kind]


@dataclass(frozen=True)
class HttpResponse:
    status: int
    body: bytes


class Transport(Protocol):
    def __call__(self, method: str, url: str, headers: Mapping[str, str], timeout: float,
                 max_bytes: int) -> HttpResponse: ...


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None  # urllib then raises the 3xx as an HTTPError


class HttpTransport:
    def __init__(self) -> None:
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())

    def __call__(self, method: str, url: str, headers: Mapping[str, str], timeout: float,
                 max_bytes: int) -> HttpResponse:
        deadline = time.monotonic() + timeout
        req = urllib.request.Request(url, headers=dict(headers), method=method)
        try:
            try:
                resp = self._opener.open(req, timeout=timeout)
            except urllib.error.HTTPError as exc:
                with exc:
                    return HttpResponse(exc.code, b"")  # an error page is never read
            with resp:
                return HttpResponse(resp.status, _read(resp, deadline, max_bytes))
        except (TimeoutError, socket.timeout):
            raise PodError("timeout") from None
        except urllib.error.URLError as exc:
            raise PodError("timeout" if isinstance(exc.reason, TimeoutError) else "unreachable") from None
        except (OSError, http.client.HTTPException):
            raise PodError("unreachable") from None


def _read(resp: http.client.HTTPResponse, deadline: float, max_bytes: int) -> bytes:
    """At most ``max_bytes``. The socket timeout covers one read, so a reply
    that trickles in is stopped by ``deadline``."""
    body = bytearray()
    while chunk := resp.read1(_CHUNK):
        body += chunk
        if len(body) > max_bytes:
            raise PodError("too_large")
        if time.monotonic() > deadline:
            raise PodError("timeout")
    return bytes(body)


def _refuse_constant(_name: str) -> NoReturn:
    raise ValueError("not JSON")


class PodClient:
    """Reads from one pod. ``budget_s`` is the time all its requests share, so
    create one per check."""

    def __init__(self, pod: Pod, transport: Transport, *, budget_s: float = CHECK_BUDGET_S,
                 clock: Callable[[], float] = time.monotonic) -> None:
        self.pod = pod
        self._transport = transport
        self._clock = clock
        self._deadline = clock() + budget_s

    def _get(self, path: str) -> HttpResponse:
        if not _PATH.fullmatch(path):
            raise ValueError("not a valid request path")
        remaining = self._deadline - self._clock()
        if remaining <= 0:
            raise PodError("timeout")
        try:
            resp = self._transport("GET", self.pod.origin + path,
                                   {"Accept": "application/json", "User-Agent": USER_AGENT},
                                   min(REQUEST_TIMEOUT_S, remaining), MAX_REPLY_BYTES)
        except OSError:
            raise PodError("unreachable") from None
        if 300 <= resp.status < 400:
            raise PodError("redirect")
        return resp

    @staticmethod
    def _json(resp: HttpResponse) -> Any:
        if resp.status != 200:
            raise PodError("unreachable")
        try:
            return json.loads(resp.body.decode("utf-8"), parse_constant=_refuse_constant)
        except (ValueError, RecursionError):
            raise PodError("malformed") from None

    def get_json(self, path: str) -> Any:
        return self._json(self._get(path))

    def get_json_or_none(self, path: str) -> Any | None:
        """None for a 404 from ComfyUI. A stopped pod's proxy also answers
        404, so that counts only while ComfyUI itself still answers."""
        resp = self._get(path)
        if resp.status == 404:
            self.confirm_reachable()
            return None
        return self._json(resp)

    def confirm_reachable(self) -> None:
        stats = self.get_json("/system_stats")
        system = stats.get("system") if isinstance(stats, dict) else None
        if not isinstance(system, dict) or not isinstance(system.get("comfyui_version"), str) \
                or not isinstance(stats.get("devices"), list):
            raise PodError("malformed")
