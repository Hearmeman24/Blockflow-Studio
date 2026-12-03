"""backend/video_tools.resolve_source: where a video tool's source clip is read from."""
from __future__ import annotations

from pathlib import Path

import pytest

from backend import cancellable, output_folder, video_tools


@pytest.fixture()
def out(tmp_path, monkeypatch):
    folder = tmp_path / "out"
    folder.mkdir()
    monkeypatch.setattr(output_folder, "search_roots", lambda: [folder])
    return folder


def test_an_absolute_path_outside_the_output_folder_is_refused(out, tmp_path):
    secret = tmp_path / "private.mov"
    secret.write_bytes(b"x")
    with pytest.raises(ValueError):
        video_tools.resolve_source(str(secret), out)


def test_an_absolute_path_inside_the_output_folder_is_used(out):
    clip = out / "clip.mp4"
    clip.write_bytes(b"x")
    assert video_tools.resolve_source(str(clip), out) == clip


def test_each_download_gets_its_own_file(out, monkeypatch):
    calls: list[Path] = []

    def fake_download(url, dest, *, timeout, cancel=None):
        calls.append(dest)
        dest.write_bytes(b"x")
        return dest

    monkeypatch.setattr(cancellable, "download_to", fake_download)
    a = video_tools.resolve_source("https://cdn.test/clip.mp4", out)
    b = video_tools.resolve_source("https://cdn.test/clip.mp4", out)
    assert len(calls) == 2 and a != b
    assert a.name.startswith("_src_") and a.suffix == ".mp4"
