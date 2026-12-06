"""Save a run in the Artifacts history for every generation job the MCP server
submitted (``source: "mcp"``) and for every character sheet (``source:
"character_sheet"``, started from the Characters page).

The Artifacts page lists runs, which the frontend pipeline runner saves for
its own runs. MCP jobs never pass through the frontend, so the backend saves
their run here when the job ends:

- COMPLETED -> a ``completed`` run holding the outputs (a ``failed`` one when
  the job holds no output of the mode's kind).
- FAILED / TIMED_OUT -> a ``failed`` run (the pipeline records failed runs too).
- CANCELLED -> no run (a cancelled pipeline run records no failure either).

The run of an MCP job starts ``run-mcp-`` and of a sheet job ``run-sheet-``;
``RUN_SOURCES`` maps each job source to its prefix, and ``backend/db.py`` reads
those prefixes back to answer the Artifacts Source filter.

``RUN_FOR_JOB_STATUS`` declares this for every job status; a new job status
fails at import until it is given a row.

Each run has the id ``run-mcp-<job_id>`` (the prefix the Artifacts MCP filter
matches), the same ``block_results`` shape the pipeline produces, and a
``flow_snapshot`` that Restore opens as a working pipeline (a ComfyUI job gets
the Remote ComfyUI block, see ``_layout``): the loader that
holds the references, the matching generation block with provider, model,
prompt and settings, and the matching viewer.

Exactly once per job, also across restarts: a row in ``mcp_job_runs`` is
written in the same transaction as the run. A run the user later deletes is
not brought back. ``sweep()`` at startup saves runs for MCP jobs that ended
while no hook was listening; it pages through every finished MCP job.

Startup order (``backend/main.py``) is load-bearing: ``install()`` first, so
a job that the next steps settle is seen by the hook; then ``sweep()``; then
the generation service's ``resume_pending()``, whose resumed jobs may end at
once. ``tests/test_mcp_runs.py`` checks that order.

Public API: ``build_flow_snapshot(job)``, ``build_run(job)``,
``save_run_for_job(job)``, ``on_job_event(event)``, ``install(store)``,
``sweep(store)``, ``init_db()``.
"""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Callable, Mapping
from datetime import datetime, timezone
from pathlib import PurePosixPath
from typing import Any
from urllib.parse import unquote, urlsplit

from backend import db, job_store
from backend.byok.spec import canonical_kind
from backend.remote_comfyui import PROVIDER as REMOTE_COMFYUI
from backend.sent_details import sent_details
from backend.statuses import BlockResultStatus, JobStatus, RunStatus

logger = logging.getLogger(__name__)

SOURCE = "mcp"
RUN_PREFIX = db._MCP_RUN_PREFIX
# A character-sheet job comes from the Characters page rather than a pipeline tab,
# and needs a run for the same reason: its browser tab may be gone when it ends.
SHEET_SOURCE = "character_sheet"
SHEET_RUN_PREFIX = db._SHEET_RUN_PREFIX
# Job source -> the prefix of the runs it saves. A job of any other source
# (pipeline) records no run here: the pipeline runner saves its own.
RUN_SOURCES: dict[str, str] = {SOURCE: RUN_PREFIX, SHEET_SOURCE: SHEET_RUN_PREFIX}
# What an unlabeled job's run is called by.
RUN_SOURCE_NAMES: dict[str, str] = {SOURCE: "MCP", SHEET_SOURCE: "Sheet"}
# The run a job gets when it reaches each status; None means no run (still
# active, or cancelled). COMPLETED is downgraded to FAILED in build_run when
# the job holds no output of its mode's kind.
RUN_FOR_JOB_STATUS: Mapping[JobStatus, RunStatus | None] = {
    JobStatus.QUEUED: None,
    JobStatus.RUNNING: None,
    JobStatus.COMPLETED: RunStatus.COMPLETED,
    JobStatus.FAILED: RunStatus.FAILED,
    JobStatus.CANCELLED: None,
    JobStatus.TIMED_OUT: RunStatus.FAILED,
}
if set(RUN_FOR_JOB_STATUS) != set(JobStatus):  # a new job status must decide its run
    raise RuntimeError("RUN_FOR_JOB_STATUS must have exactly one entry per JobStatus")
# Job statuses that get a run. blockflow_mcp/tools_jobs.py keeps a copy
# (RUN_RECORDED); tests/test_mcp_status_contract.py keeps them equal.
RUN_RECORDED_STATUSES: tuple[JobStatus, ...] = tuple(s for s in JobStatus if RUN_FOR_JOB_STATUS[s] is not None)
MARKER_TABLE = "mcp_job_runs"
# frontend/src/lib/pipeline/flow-migrations.ts CURRENT_FLOW_SCHEMA_VERSION; the
# Vitest snapshot test fails if the two drift apart.
FLOW_SCHEMA_VERSION = 6
# sweep() reads finished MCP jobs this many at a time, through all of them.
SWEEP_PAGE_SIZE = job_store.MAX_LIST_LIMIT
SWEEP_LIMIT = SWEEP_PAGE_SIZE  # former name, kept for importers

IMAGE_LOADER = ("uploadImageToTmpfiles", "Image Loader")
OMNI_LOADER = ("omniReferenceLoader", "Omni Reference Loader")
VIEWERS = {"image": ("imageViewer", "Image Viewer"), "video": ("videoViewer", "Video Viewer")}
# mode -> (block type, label, output kind, loader or None)
GENERATION_BLOCKS: dict[str, tuple[str, str, str, tuple[str, str] | None]] = {
    "text_to_image": ("textToImage", "Text to Image", "image", None),
    "image_to_image": ("imageToImage", "Image to Image", "image", IMAGE_LOADER),
    "text_to_video": ("textToVideo", "Text to Video", "video", None),
    "image_to_video": ("imageToVideo", "Image to Video", "video", IMAGE_LOADER),
    "omni_reference_to_video": ("omniReferenceToVideo", "Omni Reference to Video", "video", OMNI_LOADER),
}
OMNI_KEYS = {"video": "video_items", "image": "image_items", "audio": "audio_items"}
COMFYUI_BLOCK = ("remoteComfyui", "Remote ComfyUI")
REF_KINDS = {"image": "image-ref", "video": "video-ref", "audio": "audio-ref"}
_FRAME_ORDER = {"first_frame": 0, "last_frame": 1}
_ITEM_NUMBERS = ("size_bytes", "width", "height", "duration_s")

_lock = threading.Lock()


# ------------------------------------------------------------------ helpers


def _is_http(value: Any) -> bool:
    return isinstance(value, str) and value.strip().lower().startswith(("http://", "https://"))


def _app_local(value: Any) -> str | None:
    """An ``/outputs/...`` path for a local reference value (absolute paths under
    the output folder are rewritten), or None when it is not a safe local file."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.startswith("/outputs/"):
        return text
    from backend import output_folder
    from backend.byok import references

    try:
        resolved = references.resolve_local(text)
    except (references.UnsafePathError, ValueError, OSError):
        return None
    return output_folder.to_outputs_url(resolved)


def _label(local: str | None, url: str | None, fallback: str) -> str:
    for value in (local, url):
        if value:
            name = PurePosixPath(unquote(urlsplit(value).path)).name
            if name:
                return name
    return fallback


def _items(job_id: str, refs: list[Mapping[str, Any]], kind: str) -> list[dict[str, Any]]:
    """Loader items (frontend LoaderItem) for the references of one kind."""
    out: list[dict[str, Any]] = []
    # A job stored before sound became one kind may hold "voice": it is audio.
    for i, ref in enumerate(r for r in refs if canonical_kind(r.get("kind")) == kind):
        local = _app_local(ref.get("local"))
        url = ref.get("url").strip() if _is_http(ref.get("url")) else None
        if not local and not url:
            continue
        item_id = f"mcp-{job_id[:12]}-{kind}-{i}"
        item: dict[str, Any] = {"id": item_id, "label": _label(local, url, item_id), "status": "ready"}
        if local:
            item["local"] = local
        if url:
            item["url"] = url
        for key in _ITEM_NUMBERS:
            value = ref.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                item[key] = value
        if isinstance(ref.get("format"), str) and ref["format"]:
            item["format"] = ref["format"]
        out.append(item)
    return out


def _references(job: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    refs = (job.get("request") or {}).get("references")
    return [r for r in refs if isinstance(r, Mapping)] if isinstance(refs, list) else []


def _loader_config(job: Mapping[str, Any], loader: tuple[str, str]) -> dict[str, list[dict[str, Any]]]:
    refs = _references(job)
    job_id = str(job.get("job_id") or "job")
    if loader == OMNI_LOADER:
        return {key: _items(job_id, refs, kind) for kind, key in OMNI_KEYS.items()}
    if job.get("mode") == "image_to_video":
        # Image to Video gives the first loaded image the first frame, the second the last.
        refs = sorted(refs, key=lambda r: _FRAME_ORDER.get(str(r.get("role")), 2))
    return {"items": _items(job_id, refs, "image")}


def _is_comfyui(job: Mapping[str, Any]) -> bool:
    return job.get("provider") == REMOTE_COMFYUI


def _layout(job: Mapping[str, Any]) -> tuple[str, str, str, tuple[str, str] | None] | None:
    """The job's row of ``GENERATION_BLOCKS``, or one made from a ComfyUI
    job's own record. None when the job cannot be shown as a pipeline."""
    if not _is_comfyui(job):
        return GENERATION_BLOCKS.get(str(job.get("mode")))
    request = job.get("request") or {}
    output = request.get("output")
    kind = output.get("kind") if isinstance(output, Mapping) else None
    if kind not in VIEWERS:
        return None
    inputs = request.get("inputs")
    several = isinstance(inputs, Mapping) and any(isinstance(v, list) for v in inputs.values())
    refs = _references(job)
    if not refs:
        loader = None
    else:
        loader = OMNI_LOADER if several or any(r.get("kind") != "image" for r in refs) else IMAGE_LOADER
    return (*COMFYUI_BLOCK, kind, loader)


def _comfyui_config(job: Mapping[str, Any]) -> dict[str, Any]:
    """The Remote ComfyUI block's saved config: settings and LoRAs are kept by workflow."""
    request = job.get("request") or {}
    workflow_id = str(job.get("model"))
    return {
        "workflow_id": workflow_id,
        "prompt": request.get("prompt") or "",
        "use_upstream_prompt": False,
        "settings": {workflow_id: dict(request.get("chosen_settings") or {})},
        "loras": {workflow_id: [dict(lora) for lora in request.get("loras") or []]},
    }


def _comfyui_metadata(job: Mapping[str, Any]) -> dict[str, Any]:
    """Mirror of frontend lib/remote-comfyui/run.ts recordOfJob."""
    request = job.get("request") or {}
    return {"job_id": job.get("job_id"), "workflow_id": job.get("model"),
            "workflow_title": request.get("workflow_title") or job.get("model"),
            "workflow_version": request.get("workflow_version"), "prompt": request.get("prompt") or "",
            "settings": request.get("settings") or {}, "loras": request.get("loras") or []}


def _loader_has_items(config: Mapping[str, list[Any]]) -> bool:
    return any(config.values())


def _generation_config(job: Mapping[str, Any]) -> dict[str, Any]:
    params = (job.get("request") or {}).get("params")
    params = params if isinstance(params, Mapping) else {}
    settings = params.get("settings")
    prompt = params.get("prompt")
    return {
        "provider": job.get("provider"),
        "model": job.get("model"),
        "prompt": prompt if isinstance(prompt, str) else "",
        "use_upstream_prompt": False,
        "params": {
            "duration": params.get("duration"),
            "resolution": params.get("resolution"),
            "aspect_ratio": params.get("aspect_ratio"),
            "settings": dict(settings) if isinstance(settings, Mapping) else {},
        },
    }


def _iso(epoch: Any) -> str:
    try:
        return db.normalize_created_at(float(epoch))
    except (TypeError, ValueError):
        return db.normalize_created_at(None)


# ------------------------------------------------------------------ snapshot


def build_flow_snapshot(job: Mapping[str, Any]) -> dict[str, Any]:
    """A saved flow (frontend SavedFlow, current schema) that rebuilds the job
    as a pipeline: [loader] -> generation block -> viewer."""
    layout = _layout(job)
    if layout is None:
        raise ValueError("this job cannot be shown as a pipeline")
    gen_type, _gen_label, output_kind, loader = layout
    blocks: list[dict[str, Any]] = []
    if loader is not None:
        config = _loader_config(job, loader)
        if _loader_has_items(config):
            blocks.append({"type": loader[0], "config": config})
    blocks.append({"type": gen_type, "config": _comfyui_config(job) if _is_comfyui(job)
                   else _generation_config(job)})
    blocks.append({"type": VIEWERS[output_kind][0]})
    return {
        "name": "MCP Run",
        "version": 1,
        "schema_version": FLOW_SCHEMA_VERSION,
        "created_at": _iso(job.get("created_at")),
        "blocks": blocks,
    }


# ------------------------------------------------------------------ run


def _output_refs(job: Mapping[str, Any], kind: str) -> list[dict[str, Any]]:
    """Mirror of frontend run-generation.ts jobOutputValue."""
    meta: dict[str, Any] = {"job_id": job.get("job_id"), "provider": job.get("provider"),
                            "model": job.get("model"), "cost": job.get("cost")}
    if job.get("price_check"):
        meta["price_check"] = job["price_check"]
    meta["sent"] = sent_details(job)
    refs: list[dict[str, Any]] = []
    for out in job.get("outputs") or []:
        if not isinstance(out, Mapping) or out.get("kind") != kind:
            continue
        local = out.get("local_url") or out.get("url")
        if not isinstance(local, str) or not local:
            continue
        ref: dict[str, Any] = {"kind": REF_KINDS[kind], "local": local}
        if _is_http(out.get("url")):
            ref["url"] = out["url"]
        ref["meta"] = dict(meta)
        refs.append(ref)
    return refs


def _loader_outputs(config: Mapping[str, list[dict[str, Any]]]) -> dict[str, Any]:
    """Mirror of frontend loader-items.ts itemsToOutput, one port per kind."""
    lists = ({kind: config.get(key, []) for kind, key in OMNI_KEYS.items()}
             if "items" not in config else {"image": config["items"]})
    outputs: dict[str, Any] = {}
    for kind, items in lists.items():
        refs = []
        for item in items:
            ref: dict[str, Any] = {"kind": REF_KINDS[kind], "local": item.get("local") or item.get("url")}
            if item.get("url"):
                ref["url"] = item["url"]
            ref["label"] = item["label"]
            for key in _ITEM_NUMBERS:
                if key in item:
                    ref[key] = item[key]
            refs.append(ref)
        if refs:
            outputs[kind] = {"kind": kind, "value": refs[0] if len(refs) == 1 else refs}
    return outputs


def _model_name(model: Any) -> str:
    from backend.byok import ledger

    try:
        return ledger.get_model(str(model)).name
    except KeyError:
        return str(model)


def _run_name(job: Mapping[str, Any]) -> str:
    label = (job.get("request") or {}).get("label")
    if isinstance(label, str) and label.strip():
        return label.strip()
    source_name = RUN_SOURCE_NAMES.get(str(job.get("source")), "MCP")
    try:
        when = datetime.fromtimestamp(float(job.get("created_at")), tz=timezone.utc).astimezone()
    except (TypeError, ValueError, OverflowError, OSError):
        when = datetime.now().astimezone()
    name = (_comfyui_metadata(job)["workflow_title"] if _is_comfyui(job) else _model_name(job.get("model")))
    return f"{source_name} — {name} — {when.strftime('%b %d %I:%M %p')}"


def build_run(job: Any) -> dict[str, Any] | None:
    """The run for a finished MCP or character-sheet job (POST /api/runs shape), or
    None when the job gets no run: another source, not finished, cancelled, or an
    unknown mode."""
    if not isinstance(job, Mapping) or job.get("source") not in RUN_SOURCES or not job.get("job_id"):
        return None
    try:
        status = JobStatus(job.get("status"))
    except ValueError:
        return None
    planned = RUN_FOR_JOB_STATUS[status]
    layout = _layout(job)
    if planned is None or layout is None:
        return None
    snapshot = build_flow_snapshot(job)
    gen_type, gen_label, output_kind, loader = layout
    refs = _output_refs(job, output_kind) if planned == RunStatus.COMPLETED else []
    ok = bool(refs)

    results: list[dict[str, Any]] = []
    if snapshot["blocks"][0]["type"] != gen_type and loader is not None:
        results.append({"block_index": 0, "block_type": loader[0], "block_label": loader[1],
                        "status": BlockResultStatus.COMPLETED, "outputs": _loader_outputs(snapshot["blocks"][0]["config"])})
    value = (refs[0] if len(refs) == 1 else refs) if ok else None
    gen: dict[str, Any] = {"block_index": len(results), "block_type": gen_type, "block_label": gen_label,
                           "status": BlockResultStatus.COMPLETED if ok else BlockResultStatus.ERROR,
                           "outputs": {output_kind: {"kind": output_kind, "value": value}} if ok else {}}
    character_id = (job.get("request") or {}).get("character_id")
    if character_id:
        gen["character_id"] = character_id  # read by db._run_character_ids
    if not ok:
        error = job.get("error") if isinstance(job.get("error"), Mapping) else {}
        if planned == RunStatus.COMPLETED:
            # The job's message ("Done") would contradict the failed run.
            gen["error"] = f"The job finished but returned no {output_kind} output."
        else:
            gen["error"] = str(error.get("message") or job.get("message") or "The job finished without an output.")
    viewed = dict(gen["outputs"])
    if ok and _is_comfyui(job):
        gen["outputs"]["metadata"] = {"kind": "metadata", "value": _comfyui_metadata(job)}
    results.append(gen)
    viewer_type, viewer_label = VIEWERS[output_kind]
    results.append({"block_index": len(results), "block_type": viewer_type, "block_label": viewer_label,
                    "status": BlockResultStatus.COMPLETED if ok else BlockResultStatus.SKIPPED, "outputs": viewed})

    duration_ms = None
    try:
        duration_ms = max(0, round((float(job["completed_at"]) - float(job["created_at"])) * 1000))
    except (KeyError, TypeError, ValueError):
        pass
    return {
        "id": f"{RUN_SOURCES[str(job['source'])]}{job['job_id']}",
        "name": _run_name(job),
        "status": RunStatus.COMPLETED if ok else RunStatus.FAILED,
        "duration_ms": duration_ms,
        "flow_snapshot": snapshot,
        "block_results": results,
        "created_at": _iso(job.get("created_at")),
    }


# ------------------------------------------------------------------ storage


def init_db() -> None:
    conn = db._get_conn()
    try:
        conn.execute(f"CREATE TABLE IF NOT EXISTS {MARKER_TABLE} (job_id TEXT PRIMARY KEY, run_id TEXT NOT NULL,"
                     " saved_at TEXT NOT NULL)")
        conn.commit()
    finally:
        conn.close()


def save_run_for_job(job: Any) -> bool:
    """Save the job's run once. True when a run was written now."""
    run = build_run(job)
    if run is None:
        return False
    init_db()
    with _lock:
        conn = db._get_conn()
        try:
            conn.execute("BEGIN IMMEDIATE")
            cursor = conn.execute(f"INSERT OR IGNORE INTO {MARKER_TABLE} (job_id, run_id, saved_at) VALUES (?, ?, ?)",
                                  (job["job_id"], run["id"], db.normalize_created_at(None)))
            if cursor.rowcount == 0:
                conn.rollback()
                return False
            conn.execute(
                "INSERT OR IGNORE INTO runs (id, name, status, duration_ms, flow_snapshot, block_results, created_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?)",
                (run["id"], run["name"], run["status"], run["duration_ms"],
                 json.dumps(run["flow_snapshot"], ensure_ascii=True),
                 json.dumps(run["block_results"], ensure_ascii=True), run["created_at"]),
            )
            conn.commit()
            return True
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()


def on_job_event(event: Any) -> None:
    """Job store callback. Never raises."""
    try:
        job = event.get("job") if isinstance(event, Mapping) else None
        if isinstance(job, Mapping) and job.get("source") in RUN_SOURCES and job.get("status") in job_store.TERMINAL_STATUSES:
            save_run_for_job(job)
    except Exception as exc:  # noqa: BLE001 - a failed save must not break the job worker
        logger.warning("could not save the run for an MCP job: %s: %s", type(exc).__name__, exc)


def install(store: job_store.JobStore | None = None) -> Callable[[], None]:
    """Listen for MCP and sheet job changes on ``store``. Returns the unsubscribe function."""
    return (store or job_store.get_store()).subscribe_callback(on_job_event)


def _marked_job_ids() -> set[str]:
    init_db()
    conn = db._get_conn()
    try:
        return {row[0] for row in conn.execute(f"SELECT job_id FROM {MARKER_TABLE}").fetchall()}
    finally:
        conn.close()


def sweep(store: job_store.JobStore | None = None) -> list[str]:
    """Save runs for finished MCP jobs that have none yet. Returns their job
    ids. Pages through every such job (``SWEEP_PAGE_SIZE`` at a time); jobs
    whose run was already saved are skipped without a write."""
    store = store or job_store.get_store()
    saved: list[str] = []
    done = _marked_job_ids()
    for source in RUN_SOURCES:
        for job in store.iter_jobs(source=source, statuses=RUN_RECORDED_STATUSES, page_size=SWEEP_PAGE_SIZE):
            if job.get("job_id") in done:
                continue
            try:
                if save_run_for_job(job):
                    saved.append(job["job_id"])
            except Exception as exc:  # noqa: BLE001
                logger.warning("could not save the run for a %s job %s: %s",
                               source, job.get("job_id"), exc)
    return saved
