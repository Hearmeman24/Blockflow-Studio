from __future__ import annotations

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from backend import asset_uploads, block_uploads

router = APIRouter()


@router.post("/save-local")
async def save_local(request: Request) -> JSONResponse:
    """Save uploaded video to local /outputs directory (streamed to disk)."""
    return await block_uploads.save_local(request, default_name="video.mp4", url_key="video_url")


def _send(data: bytes, filename: str, content_type: str) -> dict:
    # The tmpfiles request takes the bytes (its shape is unchanged).
    return asset_uploads.upload_asset(data, filename=filename, content_type=content_type, media_kind="video")


@router.post("/upload")
async def upload(request: Request) -> JSONResponse:
    return await block_uploads.send_to_host(
        request, default_name="video.mp4", default_type="video/mp4", url_key="video_url", send=_send)
