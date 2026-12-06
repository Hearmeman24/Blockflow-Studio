"""/api/thumbs: small JPEG previews of output images and videos, made once.

The Artifacts grid shows these instead of loading every original (4K videos
of tens of MB). A thumbnail is cached under the user data folder, keyed by
the file's path, size and modification time and the width asked for, so a
changed file gets a new one. Anything the route cannot preview answers with
an error and the page falls back to the original.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import threading
import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from backend import config, output_folder, settings_store, thumbnails

has_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(settings_store, "DB_PATH", tmp_path / "settings.db")
    settings_store.init_db()
    data = tmp_path / "data"
    out = data / "output"
    out.mkdir(parents=True)
    monkeypatch.setattr(config, "USER_DATA_DIR", data)
    output_folder.reload()
    app = FastAPI()
    app.include_router(thumbnails.router)
    yield {"client": TestClient(app), "out": out, "cache": data / "thumbs", "tmp": tmp_path}
    output_folder.reload()


def _png(path: Path, size=(2000, 1000), mode="RGBA") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new(mode, size, (200, 30, 30, 128) if mode == "RGBA" else (200, 30, 30)).save(path)
    return path


def _mp4(path: Path, seconds: float = 1.0) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"testsrc=size=1280x720:rate=10:duration={seconds}",
         "-pix_fmt", "yuv420p", str(path)],
        check=True,
    )
    return path


def _jpeg(resp) -> Image.Image:
    from io import BytesIO
    assert resp.status_code == 200, resp.text
    assert resp.headers["content-type"] == "image/jpeg"
    img = Image.open(BytesIO(resp.content))
    assert img.format == "JPEG"
    return img


def test_image_thumbnail_is_a_resized_jpeg_and_cached(env):
    _png(env["out"] / "gen" / "a.png")
    resp = env["client"].get("/api/thumbs", params={"path": "/outputs/gen/a.png", "w": 480})
    img = _jpeg(resp)
    assert img.size == (480, 240)
    assert "max-age" in resp.headers["cache-control"]
    assert resp.headers.get("etag")
    cached = list(env["cache"].glob("*.jpg"))
    assert len(cached) == 1


def test_second_request_reuses_the_cached_file(env, monkeypatch):
    _png(env["out"] / "a.png")
    env["client"].get("/api/thumbs", params={"path": "/outputs/a.png", "w": 480})
    monkeypatch.setattr(thumbnails, "_make_image", lambda *a, **k: pytest.fail("made again"))
    img = _jpeg(env["client"].get("/api/thumbs", params={"path": "/outputs/a.png", "w": 480}))
    assert img.size == (480, 240)


def test_matching_etag_answers_304(env):
    _png(env["out"] / "a.png")
    first = env["client"].get("/api/thumbs", params={"path": "/outputs/a.png", "w": 480})
    again = env["client"].get("/api/thumbs", params={"path": "/outputs/a.png", "w": 480},
                              headers={"If-None-Match": first.headers["etag"]})
    assert again.status_code == 304
    assert again.content == b""


def test_changed_file_gets_a_new_thumbnail(env):
    src = _png(env["out"] / "a.png")
    first = env["client"].get("/api/thumbs", params={"path": "/outputs/a.png", "w": 480})
    _png(src, size=(1000, 1000))
    stat = src.stat()
    os.utime(src, ns=(stat.st_atime_ns, stat.st_mtime_ns + 5_000_000_000))
    second = env["client"].get("/api/thumbs", params={"path": "/outputs/a.png", "w": 480})
    assert _jpeg(second).size == (480, 480)
    assert second.headers["etag"] != first.headers["etag"]


def test_small_image_is_not_enlarged(env):
    _png(env["out"] / "s.png", size=(100, 50), mode="RGB")
    assert _jpeg(env["client"].get("/api/thumbs", params={"path": "/outputs/s.png", "w": 480})).size == (100, 50)


def test_url_encoded_path_with_spaces(env):
    _png(env["out"] / "chars" / "Screenshot 1.png")
    resp = env["client"].get("/api/thumbs", params={"path": "/outputs/chars/Screenshot%201.png", "w": 240})
    assert _jpeg(resp).size == (240, 120)


@pytest.mark.parametrize("w", ["0", "63", "1025", "abc", "480.5"])
def test_width_outside_the_limits_is_refused(env, w):
    _png(env["out"] / "a.png")
    resp = env["client"].get("/api/thumbs", params={"path": "/outputs/a.png", "w": w})
    assert resp.status_code == 422
    assert not env["cache"].exists() or not list(env["cache"].iterdir())


@pytest.mark.parametrize("path", ["/outputs/../settings.db", "/etc/passwd", "/outputs/", "", "/outputs/%00x.png"])
def test_paths_outside_the_output_folder_are_refused(env, path):
    (env["tmp"] / "data" / "settings.db").write_text("x")
    resp = env["client"].get("/api/thumbs", params={"path": path, "w": 240})
    assert resp.status_code in (400, 404)
    assert "settings" not in resp.text


def test_missing_file_is_404(env):
    assert env["client"].get("/api/thumbs", params={"path": "/outputs/nope.png", "w": 240}).status_code == 404


def test_symlink_escape_is_refused(env):
    secret = _png(env["tmp"] / "secret.png")
    (env["out"] / "link.png").symlink_to(secret)
    resp = env["client"].get("/api/thumbs", params={"path": "/outputs/link.png", "w": 240})
    assert resp.status_code in (400, 404)


def test_other_kinds_are_415(env):
    (env["out"] / "a.mp3").write_bytes(b"ID3")
    (env["out"] / "a.txt").write_text("hi")
    for name in ("a.mp3", "a.txt"):
        assert env["client"].get("/api/thumbs", params={"path": f"/outputs/{name}", "w": 240}).status_code == 415


def test_broken_image_is_an_error_and_caches_nothing(env):
    (env["out"] / "bad.png").write_bytes(b"not a png")
    resp = env["client"].get("/api/thumbs", params={"path": "/outputs/bad.png", "w": 240})
    assert resp.status_code == 422
    assert not env["cache"].exists() or not list(env["cache"].glob("*.jpg"))


def test_earlier_output_folder_is_searched(env):
    old = env["tmp"] / "old"
    _png(old / "a.png")
    output_folder.switch_to(str(old))
    output_folder.switch_to(str(env["tmp"] / "new"))
    assert _jpeg(env["client"].get("/api/thumbs", params={"path": "/outputs/a.png", "w": 240})).size == (240, 120)


@has_ffmpeg
def test_video_thumbnail_is_a_frame(env):
    _mp4(env["out"] / "v" / "clip.mp4")
    img = _jpeg(env["client"].get("/api/thumbs", params={"path": "/outputs/v/clip.mp4", "w": 480}))
    assert img.size == (480, 270)


@has_ffmpeg
def test_very_short_video_still_gets_a_frame(env):
    _mp4(env["out"] / "one.mp4", seconds=0.1)
    assert _jpeg(env["client"].get("/api/thumbs", params={"path": "/outputs/one.mp4", "w": 240})).width == 240


@has_ffmpeg
def test_broken_video_is_an_error(env):
    (env["out"] / "bad.mp4").write_bytes(b"\x00" * 100)
    assert env["client"].get("/api/thumbs", params={"path": "/outputs/bad.mp4", "w": 240}).status_code == 422


def test_missing_ffmpeg_is_503(env, monkeypatch):
    (env["out"] / "v.mp4").write_bytes(b"\x00" * 100)
    monkeypatch.setattr(thumbnails.shutil, "which", lambda name: None)
    assert env["client"].get("/api/thumbs", params={"path": "/outputs/v.mp4", "w": 240}).status_code == 503


def test_at_most_two_made_at_once(env, monkeypatch):
    for i in range(5):
        _png(env["out"] / f"{i}.png")
    active = 0
    peak = 0
    lock = threading.Lock()
    real = thumbnails._make_image

    def slow(src, dest, width):
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(peak, active)
        time.sleep(0.15)
        try:
            return real(src, dest, width)
        finally:
            with lock:
                active -= 1

    monkeypatch.setattr(thumbnails, "_make_image", slow)
    threads = [threading.Thread(target=thumbnails.thumbnail_for, args=(f"/outputs/{i}.png", 240)) for i in range(5)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert peak == thumbnails.MAX_CONCURRENT == 2


def test_outputs_files_are_cached_for_a_day(env):
    _png(env["out"] / "a.png")
    app = FastAPI()
    app.mount("/outputs", output_folder.OutputsStaticFiles(), name="outputs")
    resp = TestClient(app).get("/outputs/a.png")
    assert resp.status_code == 200
    assert resp.headers["cache-control"] == "public, max-age=86400"


def test_main_app_serves_thumbnails():
    from backend import main
    assert any(getattr(r, "path", None) == "/api/thumbs" for r in main.app.routes)
