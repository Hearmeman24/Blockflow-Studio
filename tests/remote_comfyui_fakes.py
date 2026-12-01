"""A small image-to-video workflow and a fake pod (mocked at the HTTP transport)."""
from __future__ import annotations

import copy
import json
import threading
from typing import Any
from urllib.parse import parse_qs, quote, urlsplit

from backend.remote_comfyui.client import HttpResponse

POD_ID = "abc123def456gh"
HOST = f"{POD_ID}-8188.proxy.runpod.net"
ORIGIN = f"https://{HOST}"
STATS = {"system": {"comfyui_version": "0.46.0"}, "devices": []}
MAX_SEED = 9007199254740991
RATIOS = [
    "1:1 (Square)", "2:3 (Portrait Photo)", "3:2 (Photo)", "3:4 (Portrait Standard)", "4:3 (Standard)",
    "9:16 (Portrait Widescreen)", "16:9 (Widescreen)", "21:9 (Ultrawide)",
]

_API: dict[str, Any] = {
    "115": {"class_type": "ResolutionSelector", "inputs": {"aspect_ratio": RATIOS[5], "megapixels": 0.7}},
    "119": {"class_type": "VHS_VideoCombine", "inputs": {"images": ["133", 0], "frame_rate": 24}},
    "121": {"class_type": "VAELoader", "inputs": {"vae_name": "video_vae.safetensors"}},
    "132": {"class_type": "PrimitiveFloat", "inputs": {"value": 5}},
    "133": {"class_type": "VAEDecode", "inputs": {"samples": ["153", 0], "vae": ["121", 0]}},
    "137": {"class_type": "Power Lora Loader (rgthree)", "inputs": {"➕ Add Lora": ""}},
    "153": {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["154", 0]}},
    "154": {"class_type": "RandomNoise", "inputs": {"noise_seed": 1}},
    "173": {"class_type": "PrimitiveStringMultiline", "inputs": {"value": "prompt"}, "_meta": {"title": "Prompt"}},
    "182": {"class_type": "LoadImage", "inputs": {"image": "input.png"}},
}

_MANIFEST: dict[str, Any] = {
    "schema": 1, "id": "test-i2v", "version": 1, "title": "Test Image to Video", "api": _API,
    "inputs": [
        {"name": "prompt", "kind": "text", "node": "173", "input": "value", "required": True},
        {"name": "image", "kind": "image", "node": "182", "input": "image", "required": True},
    ],
    "controls": [
        {"name": "aspect_ratio", "type": "select", "label": "Aspect ratio", "node": "115", "input": "aspect_ratio",
         "options": RATIOS, "default": RATIOS[5]},
        {"name": "duration", "type": "integer", "label": "Duration", "unit": "s", "node": "132", "input": "value",
         "min": 1, "max": 15, "default": 5},
        {"name": "seed", "type": "seed", "label": "Seed", "node": "154", "input": "noise_seed",
         "min": 0, "max": MAX_SEED},
    ],
    "output": {"kind": "video", "node": "119"},
    "stages": {"153": "Sampling", "119": "Saving video"},
    "models": [{"folder": "vae", "name": "video_vae.safetensors"}, {"folder": "loras", "name": "turbo.safetensors"}],
}


def manifest(**changes: Any) -> dict[str, Any]:
    return {**copy.deepcopy(_MANIFEST), **changes}


def workflow(blockflow: Any) -> dict[str, Any]:
    """The file ComfyUI saves: its own graph plus our section."""
    return {"nodes": [], "links": [], "extra": {"ds": {}, "blockflow": blockflow}}


class FakePod:
    """Answers like ComfyUI. ``overrides`` maps a request path to an
    ``HttpResponse`` or an exception and wins over everything else."""

    def __init__(self, files: dict[str, Any] | None = None) -> None:
        self.files: dict[str, Any] = {"i2v.json": workflow(manifest())} if files is None else files
        self.listing: Any = None
        self.node_classes = {n["class_type"] for n in _API.values()}
        self.combo: Any = ["COMBO", {"options": list(RATIOS)}]
        self.models = {"vae": ["video_vae.safetensors"], "loras": ["turbo.safetensors", "other.safetensors"]}
        self.overrides: dict[str, Any] = {}
        self.stopped = False
        self.paths: list[str] = []
        self._lock = threading.Lock()

    def __call__(self, method, url, headers, timeout, max_bytes) -> HttpResponse:
        assert method == "GET" and url.startswith(ORIGIN + "/"), "asked something else than the saved pod"
        path = url.removeprefix(ORIGIN)
        with self._lock:
            self.paths.append(path)
        if self.stopped:
            return HttpResponse(404, b"")
        if path in self.overrides:
            found = self.overrides[path]
            if isinstance(found, BaseException):
                raise found
            return found
        return self._answer(path)

    def _answer(self, path: str) -> HttpResponse:
        if path == "/system_stats":
            return ok(STATS)
        if path == "/userdata?dir=workflows&recurse=true":
            return ok(list(self.files) if self.listing is None else self.listing)
        if path.startswith("/userdata/"):
            for name, content in self.files.items():
                if path == "/userdata/" + quote(f"workflows/{name}", safe=""):
                    return content if isinstance(content, HttpResponse) else ok(content)
        if path.startswith("/object_info/"):
            for cls in self.node_classes:
                if path == "/object_info/" + quote(cls, safe=""):
                    inputs = {"aspect_ratio": self.combo} if cls == "ResolutionSelector" else {}
                    return ok({cls: {"input": {"required": inputs}}})
            return ok({})  # ComfyUI answers 200 and {} for a class it does not have
        if path.startswith("/models/") and path.removeprefix("/models/") in self.models:
            return ok(self.models[path.removeprefix("/models/")])
        return HttpResponse(404, b"")


def ok(value: Any) -> HttpResponse:
    return HttpResponse(200, value if isinstance(value, bytes) else json.dumps(value).encode())


class FakeStream:
    """One download reply. ``cut`` ends it early without an error, as a proxy
    that closes the connection does."""

    def __init__(self, status: int, body: bytes = b"", headers: dict[str, str] | None = None, *,
                 cut: int | None = None, length: int | None = -1, chunked: bool = False,
                 error: Exception | None = None, chunk: int = 4) -> None:
        self.status = status
        self.headers = {k.lower(): v for k, v in (headers or {}).items()}
        self.length = len(body) if length == -1 else length
        self.chunked = chunked
        self._data = body if cut is None else body[:cut]
        self._error = error
        self._chunk = chunk
        self.closed = False

    def read(self) -> bytes:
        data, self._data = self._data[:self._chunk], self._data[self._chunk:]
        if not data and self._error is not None:
            raise self._error
        return data

    def close(self) -> None:
        self.closed = True


class FakeComfy(FakePod):
    """``FakePod`` plus ComfyUI's queue, history, uploads, cancel and /view.

    Hooks: ``on_prompt(body)`` replaces the reply to POST /prompt (the prompt
    is queued only if it calls ``accept``); ``on_lookup()`` runs before each
    read of /queue, so a test can move the job along."""

    def __init__(self, files: dict[str, Any] | None = None) -> None:
        super().__init__(files)
        self.pending: list[str] = []
        self.running: list[str] = []
        self.history: dict[str, Any] = {}
        self.prompts: list[dict[str, Any]] = []
        self.uploads: list[tuple[str, bytes]] = []
        self.posts: list[tuple[str, Any]] = []
        self.views: list[dict[str, str]] = []
        self.view_headers: list[dict[str, str]] = []
        self.streams: list[Any] = []
        self.video = b"video-bytes"
        self.cancel_status = 200
        self.ignores_cancel = False
        self.upload_reply: Any = None
        self.on_prompt: Any = None
        self.on_lookup: Any = None
        self.on_upload: Any = None

    def accept(self, prompt_id: str) -> None:
        self.pending.append(prompt_id)

    def start(self, prompt_id: str | None = None) -> None:
        prompt_id = prompt_id or self.pending[0]
        self.pending.remove(prompt_id)
        self.running.append(prompt_id)

    def finish(self, prompt_id: str | None = None, outputs: Any = None, status: Any = None) -> None:
        prompt_id = prompt_id or (self.running + self.pending)[0]
        for ids in (self.running, self.pending):
            if prompt_id in ids:
                ids.remove(prompt_id)
        if outputs is None:
            outputs = {"119": {"gifs": [{"filename": "AnimateDiff_00001-audio.mp4", "subfolder": "",
                                         "type": "output", "format": "video/h264-mp4"}]}}
        self.history[prompt_id] = {
            "prompt": [1, prompt_id, {}, {}, []], "outputs": outputs,
            "status": status or {"status_str": "success", "completed": True, "messages": []},
        }

    def __call__(self, method, url, headers, timeout, max_bytes, *, body=None, error_bytes=0) -> HttpResponse:
        assert url.startswith(ORIGIN + "/"), "asked something else than the saved pod"
        path = url.removeprefix(ORIGIN)
        if method == "GET":
            if path == "/queue" and self.on_lookup is not None:
                self.on_lookup()
            return super().__call__(method, url, headers, timeout, max_bytes)
        assert method == "POST"
        self.paths.append("POST " + path)
        if path == "/prompt":
            self.prompt_timeout = timeout
        data = body if isinstance(body, bytes) else b"".join(body)
        found = self.overrides.get("POST " + path)
        if isinstance(found, BaseException):
            raise found
        if found is not None:
            return found
        if self.stopped:
            return HttpResponse(404, b"")
        if path == "/upload/image":
            return self._upload(data)
        doc = json.loads(data)
        self.posts.append((path, doc))
        return self._post(path, doc)

    def _upload(self, data: bytes) -> HttpResponse:
        head, _, rest = data.partition(b"\r\n\r\n")
        name = head.split(b'filename="', 1)[1].split(b'"', 1)[0].decode()
        boundary = data.split(b"\r\n", 1)[0]
        self.uploads.append((name, rest.split(b"\r\n" + boundary, 1)[0]))
        if self.on_upload is not None:
            self.on_upload()
        return ok(self.upload_reply or {"name": name, "subfolder": "", "type": "input"})

    def _post(self, path: str, doc: Any) -> HttpResponse:
        if path == "/prompt":
            self.prompts.append(doc)
            if self.on_prompt is not None:
                return self.on_prompt(doc)
            self.accept(doc["prompt_id"])
            return ok({"prompt_id": doc["prompt_id"], "number": 1, "node_errors": {}})
        if path.startswith("/api/jobs/") and path.endswith("/cancel"):
            if self.cancel_status != 200:
                return HttpResponse(self.cancel_status, b"")
            prompt_id = path.split("/")[3]
            known = prompt_id in self.pending + self.running
            self._stop(prompt_id, queued=True, running=True)
            return ok({"cancelled": known})
        if path == "/queue":
            assert set(doc) == {"delete"}, "only our own id may be deleted"
            for prompt_id in doc["delete"]:
                self._stop(prompt_id, queued=True, running=False)
            return HttpResponse(200, b"")
        if path == "/interrupt":
            assert doc.get("prompt_id"), "a global interrupt is never allowed"
            self._stop(doc["prompt_id"], queued=False, running=True)
            return HttpResponse(200, b"")
        return HttpResponse(404, b"")

    def _stop(self, prompt_id: str, *, queued: bool, running: bool) -> None:
        if self.ignores_cancel:
            return
        if queued and prompt_id in self.pending:
            self.pending.remove(prompt_id)
        if running and prompt_id in self.running:
            self.finish(prompt_id, outputs={}, status={
                "status_str": "error", "completed": False,
                "messages": [["execution_interrupted", {"prompt_id": prompt_id, "node_id": "153"}]]})

    def _answer(self, path: str) -> HttpResponse:
        if path == "/queue":
            return ok({"queue_running": [[0, p, {}, {}, []] for p in self.running],
                       "queue_pending": [[1, p, {}, {}, []] for p in self.pending]})
        if path.startswith("/history/"):
            prompt_id = path.removeprefix("/history/")
            return ok({prompt_id: self.history[prompt_id]} if prompt_id in self.history else {})
        return super()._answer(path)

    def open(self, url, headers, timeout) -> FakeStream:
        assert url.startswith(ORIGIN + "/view?"), "asked something else than the saved pod"
        self.views.append({k: v[0] for k, v in parse_qs(urlsplit(url).query, keep_blank_values=True).items()})
        self.view_headers.append(dict(headers))
        found = self.streams.pop(0) if self.streams else FakeStream(200, self.video, {"Content-Type": "video/mp4"})
        if isinstance(found, BaseException):
            raise found
        return found


class FakeTime:
    """Time passes only when something waits."""

    def __init__(self) -> None:
        self.now = 1_000_000.0
        self.waits = 0

    def __call__(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.waits += 1
        assert self.waits < 50_000, "waited too long"
        self.now += seconds

