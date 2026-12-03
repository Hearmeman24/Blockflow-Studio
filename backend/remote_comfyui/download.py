"""Download one output from the pod to a file of our own.

A long download can be cut off by the proxy. It continues with a Range request
only when the reply proves it is the rest of the same file: the same strong
ETag, the offset that was asked for and the same total size. Anything else
starts again from nothing. A file is kept only when all of it arrived: as many
bytes as its length says, or a chunked reply that ended.
"""
from __future__ import annotations

import os
import re
import uuid
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import BinaryIO

# The same limit, file types and free-name rule as the other generation downloads.
from backend.byok.http import USER_AGENT
from backend.byok.service import _CTYPE_EXT, _DEFAULT_EXT, DOWNLOAD_MAX_BYTES, _reserve
from backend.remote_comfyui.client import PodError, Stream, Transport
from backend.remote_comfyui.comfy import OutputFile
from backend.remote_comfyui.connection import Pod

READ_TIMEOUT_S = 60.0  # for one socket operation
TOTAL_TIMEOUT_S = 30 * 60.0
MAX_TRIES = 10
RETRY_WAIT_S = 2.0

_GENERIC_TYPES = ("", "application/octet-stream")
_CONTENT_RANGE = re.compile(r"bytes ([0-9]{1,15})-([0-9]{1,15})/([0-9]{1,15})")
_STRONG_ETAG = re.compile(r'"[!#-~]{1,200}"')

_CUT = "The result was cut off every time it was downloaded, so it was not saved. It is still on the pod."
_DISK = "The result could not be saved to the output folder. Check the free space. It is still on the pod."


class DownloadError(Exception):
    """The message is ours and safe to show."""


class _Retry(Exception):
    """This try ended early; what arrived so far may still be useful."""


class _Part:
    """The file so far, and what is needed to prove a reply is the rest of it."""

    def __init__(self, fh: BinaryIO) -> None:
        self.fh = fh
        self.clear()

    def clear(self) -> None:
        self.size = 0
        self.total: int | None = None
        self.etag: str | None = None
        self.content_type = ""
        try:
            self.fh.seek(0)
            self.fh.truncate()
        except OSError:
            raise DownloadError(_DISK) from None

    @property
    def can_continue(self) -> bool:
        return self.size > 0 and self.etag is not None and self.total is not None

    def is_rest(self, stream: Stream) -> bool:
        match = _CONTENT_RANGE.fullmatch(stream.headers.get("content-range", ""))
        return (match is not None and int(match[1]) == self.size and int(match[2]) + 1 == self.total
                and int(match[3]) == self.total and stream.headers.get("etag") == self.etag
                and _is_plain_encoding(stream))


def _is_plain_encoding(stream: Stream) -> bool:
    return stream.headers.get("content-encoding", "").strip().lower() in ("", "identity")


def _write(fh: BinaryIO, chunk: bytes) -> None:
    fh.write(chunk)


def save(pod: Pod, transport: Transport, output: OutputFile, kind: str, folder: Path, stem: str, *,
         check: Callable[[], None], sleep: Callable[[float], None], monotonic: Callable[[], float],
         max_bytes: int = DOWNLOAD_MAX_BYTES) -> Path:
    """The saved file. ``check`` runs before every read and stops the download
    by raising. Nothing partial is left behind."""
    deadline = monotonic() + TOTAL_TIMEOUT_S
    try:
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / f"{stem}.{uuid.uuid4().hex[:8]}.part"
        fh = path.open("xb")
    except OSError:
        raise DownloadError(_DISK) from None
    try:
        with fh:
            part = _Part(fh)
            _fetch(pod, transport, output, kind, part, check, sleep, monotonic, deadline, max_bytes)
            try:
                fh.flush()
            except OSError:
                raise DownloadError(_DISK) from None
        try:
            final = _reserve(folder, stem, _extension(part.content_type, kind))
            os.replace(path, final)
        except OSError:
            raise DownloadError(_DISK) from None
        return final
    finally:
        path.unlink(missing_ok=True)


def _fetch(pod: Pod, transport: Transport, output: OutputFile, kind: str, part: _Part,
           check: Callable[[], None], sleep: Callable[[float], None], monotonic: Callable[[], float],
           deadline: float, max_bytes: int) -> None:
    for attempt in range(MAX_TRIES):
        if attempt:
            sleep(RETRY_WAIT_S)
        check()
        if monotonic() >= deadline:
            break
        headers = {"User-Agent": USER_AGENT, "Accept": "*/*", "Accept-Encoding": "identity"}
        if part.can_continue:
            headers |= {"Range": f"bytes={part.size}-", "If-Range": part.etag or ""}
        else:
            part.clear()
        try:
            stream = transport.open(pod.origin + output.view_path, headers, READ_TIMEOUT_S)
        except (PodError, OSError):
            continue
        try:
            _read(stream, kind, part, check, monotonic, deadline, max_bytes)
            return
        except _Retry:
            continue
        finally:
            stream.close()
    raise DownloadError(_CUT)


def _read(stream: Stream, kind: str, part: _Part, check: Callable[[], None],
          monotonic: Callable[[], float], deadline: float, max_bytes: int) -> None:
    """Returns only when the whole file has arrived."""
    if stream.status == 206 and part.can_continue:
        if not part.is_rest(stream):
            part.clear()
            raise _Retry
    elif stream.status == 200:
        part.clear()
        _start(stream, kind, part, max_bytes)
    else:  # an error, or a range that does not fit: start again
        part.clear()
        raise _Retry

    while True:
        check()
        try:
            chunk = stream.read()
        except (PodError, OSError):
            raise _Retry from None
        if not chunk:
            break
        part.size += len(chunk)
        if part.size > max_bytes or (part.total is not None and part.size > part.total):
            raise DownloadError("The result is larger than BlockFlow downloads. It is still on the pod.")
        try:
            _write(part.fh, chunk)
        except OSError:
            raise DownloadError(_DISK) from None
        if monotonic() >= deadline:
            raise _Retry
    if part.total is None:
        if not stream.chunked:
            part.clear()  # nothing shows where this reply should have ended
            raise _Retry
    elif part.size != part.total:
        raise _Retry
    if part.size == 0:
        raise DownloadError("ComfyUI returned an empty file.")


def _start(stream: Stream, kind: str, part: _Part, max_bytes: int) -> None:
    content_type = stream.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if content_type not in _GENERIC_TYPES and not content_type.startswith(f"{kind}/"):
        raise DownloadError(f"The pod did not return the {kind} ComfyUI saved.")
    if not _is_plain_encoding(stream):
        raise DownloadError(f"The pod returned the {kind} in a form BlockFlow does not read.")
    if stream.length is not None and stream.length > max_bytes:
        raise DownloadError("The result is larger than BlockFlow downloads. It is still on the pod.")
    etag = stream.headers.get("etag", "")
    part.content_type = content_type
    part.total = stream.length
    part.etag = etag if _STRONG_ETAG.fullmatch(etag) else None


def _extension(content_type: str, kind: str, known: Mapping[str, str] = _CTYPE_EXT) -> str:
    """One of our own extensions, never the pod's file name's."""
    return known.get(content_type, _DEFAULT_EXT[kind])
