from __future__ import annotations

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from backend import asset_uploads, block_uploads, image_payload

router = APIRouter()

@router.get("/health")
def health() -> JSONResponse:
    return JSONResponse({"ok": True})


@router.post("/save-local")
async def save_local(request: Request) -> JSONResponse:
    """Save uploaded image to local /outputs directory. Deduplicates by content hash."""
    return await block_uploads.save_local(request, default_name="image.png", url_key="image_url", dedupe=True)


def _send(data: bytes, filename: str, content_type: str) -> dict:
    # Image processing and the tmpfiles request take the bytes (unchanged).
    prepared = image_payload.prepare_image_for_upload(data, filename=filename, content_type=content_type)
    return asset_uploads.upload_asset(
        prepared.data, filename=prepared.name, content_type=prepared.content_type, media_kind="image")


@router.post("/upload")
async def upload(request: Request) -> JSONResponse:
    return await block_uploads.send_to_host(
        request, default_name="image.png", default_type="image/png", url_key="image_url", send=_send)
