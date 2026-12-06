"""Small JPEG previews of output images and videos: `GET /api/thumbs`.

The Artifacts grid shows these instead of the originals, which can be 4K
videos of tens of MB. A thumbnail is made the first time it is asked for
(Pillow for images, a frame at 0.1 s from ffmpeg for videos) and kept in
`<user data>/thumbs/`, named by a hash of the file's real path, size,
modification time and the width, so a changed file gets a new one. Only files
`/outputs` would serve are read (`output_folder.locate`, which refuses
escapes). At most `MAX_CONCURRENT` are made at once. Errors leave nothing in
the cache; the page then shows the original instead.
"""
from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path

from fastapi import APIRouter, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from PIL import Image, ImageOps, UnidentifiedImageError
from starlette.concurrency import run_in_threadpool

from backend import config, output_folder

router = APIRouter()

MIN_WIDTH = 64
MAX_WIDTH = 1024
MAX_CONCURRENT = 2
JPEG_QUALITY = 80
FFMPEG_TIMEOUT_S = 30
# The URL stays the same when a file changes, so the browser checks again
# after a day (the ETag makes that a 304).
CACHE_CONTROL = "public, max-age=86400"

IMAGE_SUFFIXES = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"})
VIDEO_SUFFIXES = frozenset({".mp4", ".webm", ".mov", ".mkv", ".m4v"})

_slots = threading.BoundedSemaphore(MAX_CONCURRENT)


class ThumbnailError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def cache_dir() -> Path:
    return config.USER_DATA_DIR / "thumbs"


def _source(value: str) -> Path:
    try:
        path = output_folder.locate(value)
    except output_folder.UnsafeOutputPath:
        raise ThumbnailError(400, "The path is not inside the BlockFlow output folder.") from None
    if not path.is_file():
        raise ThumbnailError(404, "No such file.")
    return path


def _key(src: Path, width: int) -> str:
    stat = src.stat()
    raw = f"{os.path.realpath(src)}\0{stat.st_size}\0{stat.st_mtime_ns}\0{width}"
    return hashlib.sha256(raw.encode("utf-8", "surrogatepass")).hexdigest()[:32]


def _make_image(src: Path, dest: Path, width: int) -> None:
    try:
        with Image.open(src) as img:
            img.draft("RGB", (width, width * 4))
            img = ImageOps.exif_transpose(img)
            if img.mode in ("RGBA", "LA", "P"):
                img = img.convert("RGBA")
                flat = Image.new("RGB", img.size, (0, 0, 0))
                flat.paste(img, mask=img.getchannel("A"))
                img = flat
            elif img.mode != "RGB":
                img = img.convert("RGB")
            if img.width > width:
                img = img.resize((width, max(1, round(img.height * width / img.width))), Image.Resampling.LANCZOS)
            img.save(dest, "JPEG", quality=JPEG_QUALITY, optimize=True)
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError) as exc:
        raise ThumbnailError(422, "The image could not be read.") from exc


def _make_video(src: Path, dest: Path, width: int) -> None:
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        raise ThumbnailError(503, "ffmpeg is not installed.")
    # Never wider than the video itself; even height for the encoder.
    scale = f"scale='min({width},iw)':-2"
    for seek in ("0.1", "0"):
        try:
            subprocess.run(
                [ffmpeg, "-v", "error", "-y", "-ss", seek, "-i", str(src), "-frames:v", "1",
                 "-vf", scale, "-q:v", "4", "-f", "image2", "-c:v", "mjpeg", str(dest)],
                stdin=subprocess.DEVNULL, capture_output=True, timeout=FFMPEG_TIMEOUT_S, check=True,
            )
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            continue
        if dest.is_file() and dest.stat().st_size > 0:
            return
    raise ThumbnailError(422, "The video could not be read.")


def thumbnail_for(value: str, width: int) -> tuple[Path, str]:
    """The cached thumbnail for an `/outputs/...` value and its ETag, made
    if missing. Raises ThumbnailError."""
    src = _source(value)
    suffix = src.suffix.lower()
    if suffix in IMAGE_SUFFIXES:
        make = "_make_image"
    elif suffix in VIDEO_SUFFIXES:
        make = "_make_video"
    else:
        raise ThumbnailError(415, "Only images and videos have thumbnails.")
    key = _key(src, width)
    dest = cache_dir() / f"{key}.jpg"
    if dest.is_file():
        return dest, key
    with _slots:
        if dest.is_file():
            return dest, key
        dest.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=".thumb-", suffix=".jpg", dir=dest.parent)
        os.close(fd)
        tmp = Path(tmp_name)
        try:
            # Looked up at call time so tests can replace them.
            globals()[make](src, tmp, width)
            os.replace(tmp, dest)
        finally:
            tmp.unlink(missing_ok=True)
    return dest, key


@router.get("/api/thumbs")
async def get_thumbnail(request: Request, path: str = Query(""), w: str = Query("480")) -> Response:
    if not w.isdigit() or not MIN_WIDTH <= int(w) <= MAX_WIDTH:
        return JSONResponse({"ok": False, "kind": "validation",
                             "message": f"w must be a whole number from {MIN_WIDTH} to {MAX_WIDTH}."},
                            status_code=422)
    try:
        dest, key = await run_in_threadpool(thumbnail_for, path, int(w))
    except ThumbnailError as exc:
        return JSONResponse({"ok": False, "message": exc.message}, status_code=exc.status)
    etag = f'"{key}"'
    headers = {"Cache-Control": CACHE_CONTROL, "ETag": etag}
    if etag in request.headers.get("if-none-match", ""):
        return Response(status_code=304, headers=headers)
    return FileResponse(dest, media_type="image/jpeg", headers=headers)
