"""What the local video tool sidecars (Video FX, Video Stitcher) share: finding
a source clip on disk and the run route's answers.

A source is an http(s) URL (downloaded into the tool's folder under a name of
its own for each run, so two runs never share a file and a changed URL is never
served stale), an `/outputs/...` path or a path relative to the output folder
(``output_folder.locate``, which refuses escapes), or an absolute path inside
an output folder (anything else is refused). Every child process and download goes through ``backend.cancellable``,
so it stops when the client goes away.
"""
from __future__ import annotations

import hashlib
import subprocess
import threading
import uuid
from pathlib import Path
from typing import Any, Callable

from fastapi import Request
from fastapi.responses import JSONResponse

from backend import cancellable, output_folder

DOWNLOAD_TIMEOUT_S = 300


class Refused(Exception):
    """A request the route answers with 400 and this message."""


def resolve_source(src: str, download_dir: Path, cancel: threading.Event | None = None) -> Path:
    src = (src or "").strip()
    if not src:
        raise ValueError("Empty video URL")
    if src.startswith(("http://", "https://")):
        sha = hashlib.sha1(src.encode()).hexdigest()[:8]
        ext = Path(src.split("?", 1)[0]).suffix or ".mp4"
        dst = download_dir / f"_src_{uuid.uuid4().hex[:8]}_{sha}{ext}"
        return cancellable.download_to(src, dst, timeout=DOWNLOAD_TIMEOUT_S, cancel=cancel)
    if src.startswith("/outputs/") or not Path(src).is_absolute():
        try:
            return output_folder.locate(src)
        except output_folder.UnsafeOutputPath as exc:
            raise ValueError(str(exc)) from None
    path = Path(src)
    if output_folder.containing_root(path) is None:
        raise ValueError("The path is not inside the BlockFlow output folder.")
    return path


async def run_route(
    request: Request,
    work: Callable[..., Any],
    req: Any,
    answer: Callable[[Any], dict[str, Any]],
) -> JSONResponse:
    """Runs ``work(req, cancel=...)`` while the client stays connected and
    maps its outcome: ``answer(result)`` on success, 400 for ``Refused``, 499
    on cancel, 500 with the end of ffmpeg's stderr or the error otherwise."""
    try:
        result = await cancellable.run_while_connected(request, work, req)
        return JSONResponse({"ok": True, **answer(result)})
    except Refused as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=400)
    except cancellable.Cancelled:
        # The client is gone; nobody reads this.
        return JSONResponse({"ok": False, "error": "Cancelled"}, status_code=499)
    except subprocess.CalledProcessError as e:
        stderr = (e.stderr or b"").decode(errors="replace")[-800:]
        return JSONResponse({"ok": False, "error": f"ffmpeg failed: {stderr}"}, status_code=500)
    except Exception as e:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": str(e)}, status_code=500)
