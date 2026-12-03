"""The two upload routes the media loader blocks share (Upload Image, Video
Loader): keep a file in the output folder (``save_local``) or send it to the
temporary file host (``send_to_host``). Both stream the body to disk with
``upload_stream.receive_upload`` and answer ``{"ok": ..., <url_key>: ...}``.
"""
from __future__ import annotations

import hashlib
import time
from pathlib import Path
from typing import Callable

from fastapi import Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from backend import asset_uploads, config, upload_stream


def output_dir() -> Path:
    out_dir = config.output_dir()  # resolved now: follows a folder change at once
    out_dir.mkdir(parents=True, exist_ok=True)
    return out_dir


def _file_hash(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(64 * 1024), b""):
            h.update(block)
    return h.hexdigest()[:16]


def _existing_copy(out_dir: Path, size: int, content_hash: str) -> Path | None:
    """A file in ``out_dir`` with these bytes (blocking: reads candidates)."""
    for existing in out_dir.iterdir():
        if upload_stream.is_temp_file(existing):
            continue  # an upload still being received, this one included
        if existing.is_file() and existing.stat().st_size == size:
            if _file_hash(existing) == content_hash:
                return existing
    return None


async def save_local(request: Request, *, default_name: str, url_key: str, dedupe: bool = False) -> JSONResponse:
    """Save the body as ``<output folder>/<timestamp>_<name>``. With ``dedupe``
    a file with the same bytes already there is reused instead."""
    filename = request.headers.get("X-Filename", default_name)
    try:
        out_dir = await run_in_threadpool(output_dir)
    except Exception as e:
        return JSONResponse({"ok": False, "error": str(e)})

    async with upload_stream.receive_upload(request, out_dir) as body:
        if not body.size:
            return JSONResponse({"ok": False, "error": "empty body"}, status_code=400)
        try:
            if dedupe:
                existing = await run_in_threadpool(_existing_copy, out_dir, body.size, body.sha256[:16])
                if existing is not None:
                    return JSONResponse({"ok": True, url_key: f"/outputs/{existing.name}"})
            ts = time.strftime("%Y%m%d_%H%M%S")
            dest = out_dir / f"{ts}_{Path(filename).name}"  # strip any path components
            await body.commit(dest)
            return JSONResponse({"ok": True, url_key: f"/outputs/{dest.name}"})
        except Exception as e:
            return JSONResponse({"ok": False, "error": str(e)})


async def send_to_host(
    request: Request,
    *,
    default_name: str,
    default_type: str,
    url_key: str,
    send: Callable[[bytes, str, str], dict],
) -> JSONResponse:
    """Send the body to the file host with ``send(data, filename, content_type)``
    (run in a worker thread) and answer its URL, provider and expiry."""
    filename = request.headers.get("X-Filename", default_name)
    content_type = request.headers.get("X-Content-Type", default_type)
    try:
        out_dir = await run_in_threadpool(output_dir)
    except Exception as e:
        return JSONResponse({"ok": False, "error": str(e)})

    async with upload_stream.receive_upload(request, out_dir) as body:
        if not body.size:
            return JSONResponse({"ok": False, "error": "empty body"}, status_code=400)
        try:
            uploaded = await run_in_threadpool(lambda: send(body.read_bytes(), filename, content_type))
            return JSONResponse({
                "ok": True,
                url_key: uploaded["url"],
                "provider": uploaded["provider"],
                "expires_at": uploaded["expires_at"],
            })
        except asset_uploads.RemoteAssetUploadDisabled as e:
            return JSONResponse({"ok": False, "error": str(e), "provider": "local_only"})
        except Exception as e:
            return JSONResponse({"ok": False, "error": str(e)})
