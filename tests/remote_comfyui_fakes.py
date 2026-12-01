"""A small image-to-video workflow and a fake pod (mocked at the HTTP transport)."""
from __future__ import annotations

import copy
import json
import threading
from typing import Any
from urllib.parse import quote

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
