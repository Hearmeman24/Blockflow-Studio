"""ComfyUI's own API for one prompt: send it, find it, cancel it, read its result.

Nothing here retries a submit, touches another prompt, or repeats text from a
reply: results are our own types, and node ids are returned only for the
caller to look up in names it already trusts.
"""
from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any
from urllib.parse import quote

from backend.remote_comfyui.client import MAX_LARGE_REPLY_BYTES, PodClient, PodError, parse_json

SUBMIT_TIMEOUT_S = 60.0  # ComfyUI checks the whole graph before it answers
MAX_OUTPUTS = 32
MAX_ERROR_BYTES = 256 * 1024
MAX_NAME = 255
MAX_SUBFOLDER = 512

# Also what keeps /interrupt from ever being the global one (an empty id).
_PROMPT_ID = re.compile(r"[0-9A-Za-z_-]{1,64}")


def is_prompt_id(value: Any) -> bool:
    return isinstance(value, str) and _PROMPT_ID.fullmatch(value) is not None


def _checked_id(prompt_id: Any) -> str:
    if not is_prompt_id(prompt_id):
        raise ValueError("not a prompt id")
    return prompt_id


# === submit =================================================================

@dataclass(frozen=True)
class Accepted:
    """ComfyUI queued the prompt under our id."""


@dataclass(frozen=True)
class OtherId:
    """It queued the prompt under another id: None when that id is not safe to use."""

    prompt_id: str | None


@dataclass(frozen=True)
class Refused:
    """It checked the graph and did not queue it. Untrusted node ids."""

    nodes: tuple[str, ...]


@dataclass(frozen=True)
class Uncertain:
    """No clear reply: the prompt may have been queued."""


Submitted = Accepted | OtherId | Refused | Uncertain


def submit(client: PodClient, graph: Mapping[str, Any], prompt_id: str, client_id: str) -> Submitted:
    """POST /prompt once. Anything that is not clearly a yes or a no from
    ComfyUI itself (a proxy's error page, for example) is ``Uncertain``."""
    payload = {"prompt": graph, "prompt_id": _checked_id(prompt_id), "client_id": client_id}
    try:
        resp = client.post("/prompt", payload, error_bytes=MAX_ERROR_BYTES, timeout=SUBMIT_TIMEOUT_S)
        reply = parse_json(resp.body)
    except PodError:
        return Uncertain()
    if not isinstance(reply, dict):
        return Uncertain()
    if resp.status == 400 and isinstance(reply.get("error"), dict) and isinstance(reply.get("node_errors"), dict):
        return Refused(tuple(reply["node_errors"]))
    queued = reply.get("prompt_id")
    if resp.status != 200 or not isinstance(queued, str) or not queued:
        return Uncertain()
    if queued == prompt_id:
        return Accepted()
    return OtherId(queued if is_prompt_id(queued) else None)


# === find ===================================================================

class Place(StrEnum):
    QUEUED = "queued"
    RUNNING = "running"
    FINISHED = "finished"
    ABSENT = "absent"  # ComfyUI answered, and has it in neither list


@dataclass(frozen=True)
class Found:
    place: Place
    entry: Mapping[str, Any] = field(default_factory=dict)  # the history entry when finished


def _holds(items: list[Any], prompt_id: str) -> bool:
    return any(isinstance(item, list) and len(item) > 1 and item[1] == prompt_id for item in items)


def _find_queued(client: PodClient, prompt_id: str) -> Place:
    queue = client.get_json("/queue", max_bytes=MAX_LARGE_REPLY_BYTES)
    running = queue.get("queue_running") if isinstance(queue, dict) else None
    pending = queue.get("queue_pending") if isinstance(queue, dict) else None
    if not isinstance(running, list) or not isinstance(pending, list):
        raise PodError("malformed")
    if _holds(running, prompt_id):
        return Place.RUNNING
    return Place.QUEUED if _holds(pending, prompt_id) else Place.ABSENT


def find(client: PodClient, prompt_id: str) -> Found:
    """Raises ``PodError`` unless ComfyUI itself answers both questions. A job
    only moves from the queue to the history, so the queue is read first."""
    place = _find_queued(client, _checked_id(prompt_id))
    if place is not Place.ABSENT:
        return Found(place)
    history = client.get_json(f"/history/{prompt_id}", max_bytes=MAX_LARGE_REPLY_BYTES)
    if not isinstance(history, dict):
        raise PodError("malformed")
    if prompt_id not in history:
        return Found(Place.ABSENT)
    if not isinstance(history[prompt_id], dict):
        raise PodError("malformed")
    return Found(Place.FINISHED, history[prompt_id])


# === cancel =================================================================

def cancel(client: PodClient, prompt_id: str) -> bool:
    """Ask ComfyUI to stop this prompt, queued or running, and no other. True
    when it says it did; use ``find`` to confirm. A ComfyUI without the job
    endpoint answers 404, or 405 because its web pages take only GET."""
    _checked_id(prompt_id)
    resp = client.post(f"/api/jobs/{prompt_id}/cancel", {})
    if resp.status == 200:
        reply = parse_json(resp.body)
        return isinstance(reply, dict) and reply.get("cancelled") is True
    if resp.status not in (404, 405):
        raise PodError("unreachable")
    client.confirm_reachable()  # a stopped pod's proxy answers 404 too
    _expect_ok(client, "/queue", {"delete": [prompt_id]})
    # Only while ours is the one running: an interrupt is never sent otherwise.
    if _find_queued(client, prompt_id) is Place.RUNNING:
        _expect_ok(client, "/interrupt", {"prompt_id": prompt_id})
    return False


def _expect_ok(client: PodClient, path: str, payload: Any) -> None:
    if client.post(path, payload).status != 200:
        raise PodError("unreachable")


# === result =================================================================

class ResultError(Exception):
    """ComfyUI finished, but its output cannot be used. The message is ours."""


@dataclass(frozen=True)
class Interrupted:
    """Stopped in ComfyUI, not by BlockFlow."""


@dataclass(frozen=True)
class ExecutionFailed:
    node: str | None  # untrusted node id
    out_of_memory: bool


class ExecutionEnded(Exception):
    """ComfyUI did not finish the prompt."""

    def __init__(self, reason: Interrupted | ExecutionFailed) -> None:
        super().__init__(type(reason).__name__)
        self.reason = reason


@dataclass(frozen=True)
class OutputFile:
    """Checked, and only ever used to ask /view for the file."""

    filename: str
    subfolder: str
    type: str

    @property
    def view_path(self) -> str:
        return (f"/view?filename={quote(self.filename, safe='')}&subfolder={quote(self.subfolder, safe='')}"
                f"&type={quote(self.type, safe='')}")


_OUTPUT_KEYS = ("gifs", "videos", "video", "images")  # VHS lists its videos as "gifs"
_TYPES = ("output", "temp")
_EXTENSIONS = {"video": (".mp4", ".webm", ".mov", ".mkv"),
               "image": (".png", ".jpg", ".jpeg", ".webp", ".gif")}
_OUT_OF_MEMORY = frozenset({"OutOfMemoryError", "torch.OutOfMemoryError", "torch.cuda.OutOfMemoryError"})


def read_result(entry: Mapping[str, Any], node: str, kind: str) -> tuple[OutputFile, ...]:
    """The files of ``kind`` the output node saved, or raises ``ResultError``
    or ``ExecutionEnded``. Any unsafe name refuses the whole result."""
    status = entry.get("status")
    if isinstance(status, dict) and (status.get("status_str") == "error" or status.get("completed") is False):
        raise ExecutionEnded(_why_it_ended(status.get("messages")))
    outputs = entry.get("outputs")
    saved = outputs.get(node) if isinstance(outputs, dict) else None
    files: dict[OutputFile, None] = {}
    for key in _OUTPUT_KEYS:
        items = saved.get(key) if isinstance(saved, dict) else None
        for item in items if isinstance(items, list) else []:
            if isinstance(item, dict):
                files[_output_file(item)] = None
    wanted = tuple(f for f in files if f.filename.lower().endswith(_EXTENSIONS[kind]))
    if not wanted:
        raise ResultError(f"ComfyUI finished, but its output node saved no {kind}.")
    if len(wanted) > MAX_OUTPUTS:
        raise ResultError(f"ComfyUI saved more than {MAX_OUTPUTS} files for this run, which is more than "
                          "BlockFlow downloads. They are still on the pod.")
    return wanted


def _why_it_ended(messages: Any) -> Interrupted | ExecutionFailed:
    for message in messages if isinstance(messages, list) else []:
        if not isinstance(message, list) or len(message) != 2 or not isinstance(message[1], dict):
            continue
        event, data = message
        if event == "execution_interrupted":
            return Interrupted()
        if event == "execution_error":
            node, error = data.get("node_id"), data.get("exception_type")
            return ExecutionFailed(node if isinstance(node, str) else None,
                                   isinstance(error, str) and error in _OUT_OF_MEMORY)
    return ExecutionFailed(None, False)


def _is_plain(value: Any, limit: int) -> bool:
    """Printable text without what ComfyUI or a path gives a meaning to: "%"
    (decoded again), ":" ("blake3:..."), brackets ("name [input]"), "\\"."""
    return (isinstance(value, str) and len(value) <= limit and value.isprintable()
            and not set(value) & set("%:[]\\"))


def _output_file(item: dict[str, Any]) -> OutputFile:
    filename, subfolder, kind = item.get("filename"), item.get("subfolder"), item.get("type")
    if not (_is_plain(filename, MAX_NAME) and filename and "/" not in filename and ".." not in filename
            and _is_plain(subfolder, MAX_SUBFOLDER)
            and (subfolder == "" or all(part not in ("", ".", "..") for part in subfolder.split("/")))
            and isinstance(kind, str) and kind in _TYPES):
        raise ResultError("ComfyUI returned an unsafe output name, so BlockFlow did not download it.")
    return OutputFile(filename, subfolder, kind)
