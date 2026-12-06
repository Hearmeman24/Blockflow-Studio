"""What a job sent, ready to show: the model's name, the prompt as sent, the
settings, the LoRAs and the reference files.

Derived from the job's stored request each time a job is served
(``job_routes``) and when an MCP job's run is built (``mcp_runs``); never
stored on the job. The frontend copies it onto every output ref as
``meta.sent`` (``lib/sent-details.ts``), which is all Artifacts reads.

A job's request has one of two shapes, told apart by its provider: a ledger
provider's ``{params, references}`` (``byok.service``) or a Remote ComfyUI
workflow's ``{workflow_title, prompt, inputs, settings, loras, references}``
(``remote_comfyui.service``). A malformed request gives empty fields, never
an error: this only describes a job.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from backend.byok import ledger
from backend.byok.spec import canonical_kind
from backend.remote_comfyui import PROVIDER as REMOTE_COMFYUI

_MEDIA_KINDS = ("image", "video", "audio")
# A ledger request's own top-level settings, in the order they are shown.
_TOP_LEVEL = (("resolution", "Resolution", ""), ("aspect_ratio", "Aspect ratio", ""), ("duration", "Duration", " s"))


def _map(value: Any) -> Mapping[str, Any]:
    return value if isinstance(value, Mapping) else {}


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _humanize(key: str) -> str:
    words = key.replace("_", " ").strip()
    return words[:1].upper() + words[1:]


def _value(value: Any, suffix: str = "") -> str | None:
    """How a setting reads, or None when it was off or empty."""
    if value is True:
        return "On"
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int | float) or (isinstance(value, str) and value.strip()):
        return f"{str(value).strip()}{suffix}"
    return None


def _rows(pairs: list[tuple[str, Any, str]]) -> list[dict[str, str]]:
    rows = []
    for label, raw, suffix in pairs:
        value = _value(raw, suffix)
        if value is not None:
            rows.append({"label": label, "value": value})
    return rows


def _references(raw: Any) -> list[dict[str, str]]:
    out = []
    for ref in raw if isinstance(raw, list) else []:
        ref = _map(ref)
        kind = canonical_kind(ref.get("kind"))
        if kind not in _MEDIA_KINDS:
            continue
        item = {"kind": kind}
        for field in ("local", "url"):
            if _text(ref.get(field)):
                item[field] = ref[field].strip()
        if len(item) > 1:
            out.append(item)
    return out


def _ledger(job: Mapping[str, Any], request: Mapping[str, Any]) -> dict[str, Any]:
    model_id = str(job.get("model") or "")
    model = ledger.find_model(model_id)
    spec = ledger.get_mode_spec(str(job.get("provider")), model_id, str(job.get("mode"))) if model else None
    labels = {s.key: s.label for s in spec.settings} if spec else {}
    params = _map(request.get("params"))
    settings = _map(params.get("settings"))
    return {
        "model": model.name if model else model_id,
        "prompt": _text(params.get("prompt")),
        "settings": _rows([(label, params.get(key), suffix) for key, label, suffix in _TOP_LEVEL]
                          + [(labels.get(key) or _humanize(key), v, "") for key, v in settings.items()]),
        "loras": [],
        "references": _references(request.get("references")),
    }


def _remote_comfyui(job: Mapping[str, Any], request: Mapping[str, Any]) -> dict[str, Any]:
    # Jobs from before the record kept a prompt: the one text input.
    prompt = request.get("prompt")
    if not isinstance(prompt, str):
        prompt = next((v for v in _map(request.get("inputs")).values()
                       if isinstance(v, str) and not v.startswith("/outputs/")), "")
    loras = [{"name": lora["name"], "strength": lora.get("strength")}
             for lora in (request.get("loras") if isinstance(request.get("loras"), list) else [])
             if isinstance(lora, Mapping) and _text(lora.get("name"))]
    return {
        "model": _text(request.get("workflow_title")) or str(job.get("model") or ""),
        "prompt": _text(prompt),
        "settings": _rows([(_humanize(k), v, "") for k, v in _map(request.get("settings")).items()]),
        "loras": loras,
        "references": _references(request.get("references")),
    }


def sent_details(job: Mapping[str, Any]) -> dict[str, Any]:
    request = _map(job.get("request"))
    if job.get("provider") == REMOTE_COMFYUI:
        return _remote_comfyui(job, request)
    return _ledger(job, request)


def with_sent(job: dict[str, Any]) -> dict[str, Any]:
    """The job as served: with ``sent`` merged in."""
    return {**job, "sent": sent_details(job)}
