"""A bounded HTTP client for one pod, on stdlib ``urllib``.

It asks only the saved origin, follows no redirect, ignores environment
proxies, and limits the time and size of every reply, plus the total time of a
whole check. Replies are untrusted. ``PodError`` messages are fixed texts, so
no URL, header or reply body reaches an error or a log. An error reply's body
is read only when the caller asks for it. Tests replace the transport.
"""
from __future__ import annotations

import contextlib
import http.client
import json
import os
import re
import socket
import threading
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable, Iterable, Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, NoReturn, Protocol, TypeVar

from backend.byok.http import USER_AGENT  # RunPod's proxy is behind Cloudflare too
from backend.remote_comfyui.connection import Pod

REQUEST_TIMEOUT_S = 10.0
CHECK_BUDGET_S = 45.0
MAX_REPLY_BYTES = 2 * 1024 * 1024
MAX_LARGE_REPLY_BYTES = 8 * 1024 * 1024  # the queue and history hold graphs; a node can list every model
# Just under ComfyUI's default upload limit (100 MB), which the form counts towards.
MAX_UPLOAD_BYTES = 95 * 1024 * 1024
UPLOAD_TIMEOUT_S = 60.0  # for one socket operation
_CHUNK = 64 * 1024

# A request target: printable ASCII without spaces or "#", never "//host".
_PATH = re.compile(r"/(?!/)[!\"$-~]*")

T = TypeVar("T")

# Parsed JSON can be many times larger than its text, so across the app one
# reply at a time is parsed and reduced to what is kept of it (``use``).
_parsing = threading.Lock()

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


class StatusError(PodError):
    """An HTTP error: from ComfyUI about one request, or from the proxy of a
    pod that cannot be reached. Only ``confirm_reachable`` tells which."""

    def __init__(self, status: int) -> None:
        super().__init__("unreachable")
        self.status = status


class _CheckFailed(Exception):
    """Carries an error of the caller's upload check through the transport,
    which would turn some kinds into a connection problem."""

    def __init__(self, error: Exception) -> None:
        super().__init__()
        self.error = error


class LocalFileError(Exception):
    """A problem with the user's own file. Not an ``OSError``, which urllib
    would turn into a connection problem."""


@dataclass(frozen=True)
class HttpResponse:
    status: int
    body: bytes


class Stream(Protocol):
    """One download reply. ``read`` returns ``b""`` at the end, also when the
    connection was cut: compare with ``length``. A ``chunked`` reply that is
    cut raises ``PodError`` instead."""

    status: int
    headers: Mapping[str, str]  # lower-case names
    length: int | None
    chunked: bool

    def read(self) -> bytes: ...
    def close(self) -> None: ...


class Transport(Protocol):
    def __call__(self, method: str, url: str, headers: Mapping[str, str], timeout: float, max_bytes: int, *,
                 body: bytes | Iterable[bytes] | None = None, error_bytes: int = 0,
                 on_bytes: Callable[[int], None] | None = None) -> HttpResponse:
        """``on_bytes`` gets the size of each part of a reply as it is read,
        and stops the reading by raising."""
        ...

    def open(self, url: str, headers: Mapping[str, str], timeout: float) -> Stream: ...


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never parses Location: a malformed one raises an error that can hold the pod's host."""

    def http_error_302(self, *args: Any, **kwargs: Any) -> None:
        return None  # urllib then raises the 3xx as an HTTPError

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


@contextlib.contextmanager
def _pod_errors() -> Iterator[None]:
    try:
        yield
    except (TimeoutError, socket.timeout):
        raise PodError("timeout") from None
    except urllib.error.URLError as exc:
        raise PodError("timeout" if isinstance(exc.reason, TimeoutError) else "unreachable") from None
    except (OSError, ValueError, http.client.HTTPException):  # a ValueError's text can hold the address
        raise PodError("unreachable") from None


class _Stream:
    def __init__(self, resp: Any, status: int) -> None:
        self._resp = resp
        self.status = status
        self.headers = {name.lower(): value for name, value in resp.headers.items()}
        self.chunked = bool(getattr(resp, "chunked", False))
        length = getattr(resp, "length", None)
        self.length = length if isinstance(length, int) else None

    def read(self) -> bytes:
        if self.status >= 300:
            return b""  # an error page is never read
        with _pod_errors():
            return self._resp.read1(_CHUNK)

    def close(self) -> None:
        self._resp.close()


class HttpTransport:
    def __init__(self) -> None:
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())

    def __call__(self, method: str, url: str, headers: Mapping[str, str], timeout: float, max_bytes: int, *,
                 body: bytes | Iterable[bytes] | None = None, error_bytes: int = 0,
                 on_bytes: Callable[[int], None] | None = None) -> HttpResponse:
        deadline = time.monotonic() + timeout
        with _pod_errors():
            req = urllib.request.Request(url, data=body, headers=dict(headers), method=method)
            try:
                resp = self._opener.open(req, timeout=timeout)
            except urllib.error.HTTPError as exc:
                with exc:
                    return HttpResponse(exc.code, _read_error(exc, time.monotonic() + timeout, error_bytes))
            if body is not None:
                deadline = time.monotonic() + timeout  # sending the body took its own time
            with resp:
                return HttpResponse(resp.status, _read(resp, deadline, max_bytes, on_bytes))

    def open(self, url: str, headers: Mapping[str, str], timeout: float) -> Stream:
        with _pod_errors():
            req = urllib.request.Request(url, headers=dict(headers))
            try:
                resp = self._opener.open(req, timeout=timeout)
            except urllib.error.HTTPError as exc:
                return _Stream(exc, exc.code)
            return _Stream(resp, resp.status)


def _read(resp: Any, deadline: float, max_bytes: int, on_bytes: Callable[[int], None] | None = None) -> bytes:
    """At most ``max_bytes``. The socket timeout covers one read, so a reply
    that trickles in is stopped by ``deadline``."""
    body = bytearray()
    while chunk := resp.read1(_CHUNK):
        if on_bytes is not None:
            on_bytes(len(chunk))
        body += chunk
        if len(body) > max_bytes:
            raise PodError("too_large")
        if time.monotonic() > deadline:
            raise PodError("timeout")
    return bytes(body)


def _read_error(exc: urllib.error.HTTPError, deadline: float, max_bytes: int) -> bytes:
    if max_bytes <= 0 or exc.fp is None:
        return b""
    try:
        return _read(exc, deadline, max_bytes)
    except PodError:
        return b""


def _refuse_constant(_name: str) -> NoReturn:
    raise ValueError("not JSON")


def parse_json(body: bytes) -> Any:
    try:
        return json.loads(body.decode("utf-8"), parse_constant=_refuse_constant)
    except (ValueError, RecursionError):
        raise PodError("malformed") from None


class PodClient:
    """Talks to one pod. ``budget_s`` is the time all its requests share, so
    create one per check."""

    def __init__(self, pod: Pod, transport: Transport, *, budget_s: float = CHECK_BUDGET_S,
                 clock: Callable[[], float] = time.monotonic) -> None:
        self.pod = pod
        self._transport = transport
        self._clock = clock
        self._deadline = clock() + budget_s

    def _send(self, method: str, path: str, *, timeout: float = REQUEST_TIMEOUT_S,
              max_bytes: int = MAX_REPLY_BYTES, headers: Mapping[str, str] | None = None, **kwargs: Any) -> HttpResponse:
        if not _PATH.fullmatch(path):
            raise ValueError("not a valid request path")
        remaining = self._deadline - self._clock()
        if remaining <= 0:
            raise PodError("timeout")
        try:
            resp = self._transport(method, self.pod.origin + path,
                                   {"Accept": "application/json", "User-Agent": USER_AGENT, **(headers or {})},
                                   min(timeout, remaining), max_bytes, **kwargs)
        except OSError:
            raise PodError("unreachable") from None
        if 300 <= resp.status < 400:
            raise PodError("redirect")
        return resp

    @staticmethod
    def _json(resp: HttpResponse, use: Callable[[Any], T] | None = None) -> Any:
        if resp.status != 200:
            raise StatusError(resp.status)
        if use is None:
            return parse_json(resp.body)
        with _parsing:
            return use(parse_json(resp.body))

    def get_json(self, path: str, *, use: Callable[[Any], T] | None = None, **limits: Any) -> Any:
        """The reply, or what ``use`` makes of it. ``use`` runs alone (see
        ``_parsing``), keeps only what it needs and sends no request.
        ``limits``: ``max_bytes`` and ``on_bytes``."""
        return self._json(self._send("GET", path, **limits), use)

    def get_json_or_none(self, path: str, *, use: Callable[[Any], T] | None = None) -> Any | None:
        """None for a 404 from ComfyUI. A stopped pod's proxy also answers
        404, so that counts only while ComfyUI itself still answers."""
        resp = self._send("GET", path)
        if resp.status == 404:
            self.confirm_reachable()
            return None
        return self._json(resp, use)

    def confirm_reachable(self) -> None:
        stats = self.get_json("/system_stats")
        system = stats.get("system") if isinstance(stats, dict) else None
        if not isinstance(system, dict) or not isinstance(system.get("comfyui_version"), str) \
                or not isinstance(stats.get("devices"), list):
            raise PodError("malformed")

    def post(self, path: str, payload: Any, *, error_bytes: int = 0,
             timeout: float = REQUEST_TIMEOUT_S) -> HttpResponse:
        """Sent once. ``error_bytes``: how much of an error reply may be read."""
        return self._send("POST", path, timeout=timeout, headers={"Content-Type": "application/json"},
                          body=json.dumps(payload, allow_nan=False).encode("ascii"), error_bytes=error_bytes)

    def upload_input(self, path: Path, name: str, check: Callable[[], None]) -> None:
        """Stream ``path`` into ComfyUI's input folder as ``name``, which the
        caller made (plain ASCII and unique). ``check`` runs before every chunk
        and stops the upload by raising."""
        try:
            fh = path.open("rb")
        except OSError:
            raise LocalFileError("The input file could not be read.") from None
        with fh:
            size = os.fstat(fh.fileno()).st_size
            if size <= 0:
                raise LocalFileError("The input file is empty.")
            if size > MAX_UPLOAD_BYTES:
                raise LocalFileError(f"The input file is larger than {MAX_UPLOAD_BYTES // 1024 ** 2} MB.")
            boundary = f"----blockflow{uuid.uuid4().hex}"
            head = (f'--{boundary}\r\nContent-Disposition: form-data; name="image"; filename="{name}"\r\n'
                    "Content-Type: application/octet-stream\r\n\r\n").encode("ascii")
            tail = (f'\r\n--{boundary}\r\nContent-Disposition: form-data; name="type"\r\n\r\ninput'
                    f"\r\n--{boundary}--\r\n").encode("ascii")

            def body() -> Iterator[bytes]:
                yield head
                remaining = size
                while remaining:
                    try:
                        check()
                    except Exception as err:  # noqa: BLE001 - raised again below, as it is
                        raise _CheckFailed(err) from None
                    try:
                        chunk = fh.read(min(_CHUNK, remaining))
                    except OSError:
                        raise LocalFileError("The input file could not be read.") from None
                    if not chunk:
                        raise LocalFileError("The input file changed while it was being sent.")
                    remaining -= len(chunk)
                    yield chunk
                yield tail

            try:
                reply = self._json(self._send("POST", "/upload/image", timeout=UPLOAD_TIMEOUT_S, body=body(), headers={
                    "Content-Type": f"multipart/form-data; boundary={boundary}",
                    "Content-Length": str(len(head) + size + len(tail)),
                }))
            except _CheckFailed as failed:
                raise failed.error from None
        # Another name or folder would not be the file the graph is given.
        if not isinstance(reply, dict) or (reply.get("name"), reply.get("subfolder"), reply.get("type")) != (
                name, "", "input"):
            raise PodError("malformed")
