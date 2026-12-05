"""Run a labelled workflow on the pod as a job in the shared job store.

- ``submit(payload) -> job`` checks everything on the saved pod, stores a
  QUEUED job and starts its worker (raises ``RunRefused``).
- ``validate(payload) -> readiness`` makes the same checks and nothing else.
- ``resume_pending()`` after a restart: follows jobs on the same pod, or fails
  them. It never submits.
- ``wait_for_job``, ``shutdown``: as in ``backend.byok.service``.

A job is sent to ComfyUI at most once. Its id is stored before the one POST,
and a lost reply is settled by looking that id up. Polling decides how a job
ends; the socket only updates what is shown. A job keeps the pod it started
on, whatever happens to the saved connection, and stops nothing on the pod but
itself. No URL and no graph is stored, and no text from a reply is shown or
logged. The worker's states are ``states.RunState``.
"""
from __future__ import annotations

import copy
import json
import logging
import math
import random
import re
import threading
import time
import uuid
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from dataclasses import dataclass
from pathlib import Path
from typing import Any, assert_never
from urllib.parse import quote

from backend import job_store
from backend.byok import references
from backend.remote_comfyui import PROVIDER, comfy, connection, download, live, readiness
from backend.remote_comfyui.client import HttpTransport, LocalFileError, PodClient, PodError, Transport
from backend.remote_comfyui.comfy import Place
from backend.remote_comfyui.connection import Pod
from backend.remote_comfyui.discovery import shown
from backend.remote_comfyui.live import Reader, SocketClosed, SocketIdle, Step, Throttle
from backend.remote_comfyui.manifest import (
    INPUT_KINDS,
    OUTPUT_KINDS,
    REFERENCES_INPUT,
    Manifest,
    SeedControl,
    SelectControl,
    is_lora_key,
)
from backend.remote_comfyui.states import RunEvent, RunState, next_run
from backend.remote_comfyui.validation import (
    Issue,
    files_of,
    validate_controls,
    validate_inputs,
    validate_loras,
)
from backend.statuses import ErrorKind, JobStatus, RemoteConnectionStatus, RemoteReadinessStatus

logger = logging.getLogger(__name__)

JOB_TIMEOUT_S = 60 * 60.0     # as for the other generation jobs
POLL_S = 2.0
POLL_BUDGET_S = 20.0          # for the requests of one poll
CONTACT_GRACE_S = 5 * 60.0    # how long a pod may not answer before the job fails
# Lookups in a row that find the id nowhere. After a lost reply ComfyUI may
# still be checking the graph, so there are enough for about a minute.
ABSENT_CHECKS = 5
CONFIRM_CHECKS = 30
CANCEL_CHECK_S = 0.5
CANCEL_TRIES = 10
CANCEL_WAIT_S = 1.0
UPLOAD_BUDGET_S = 10 * 60.0   # for all the files of a job
RECONNECT_FIRST_S = 1.0
RECONNECT_MAX_S = 30.0
MAX_WORKERS = 8
MAX_CLIENT_REQUEST_ID = 200
MAX_RUN_LABEL = 200           # as in byok.service
MCP_SOURCE = "mcp"
MODE = "workflow"
OUTPUT_SUBDIR = "remote_comfyui"

# ``remote_status``: whether ComfyUI is known to have the job. Decides where a
# restart starts and what it says when the id is nowhere.
SENDING, SUBMITTED = "sending", "submitted"

# Replaced by tests; nothing else talks to the pod or tells the time.
transport: Transport = HttpTransport()
open_socket: Callable[[str], live.LiveSocket] = live.connect
sleep: Callable[[float], None] = time.sleep
monotonic: Callable[[], float] = time.monotonic
clock: Callable[[], float] = time.time
choose_seed: Callable[[int, int], int] = random.SystemRandom().randint

NOT_CONFIGURED = "Connect a RunPod pod first."
INVALID_CONNECTION = "The saved pod address is not valid. Paste it again."
CHANGED = "The pod or this workflow changed. Refresh the workflows and check the settings, then run again."
MAY_RUN = "It may still be running on the pod."
CANCEL_UNCONFIRMED = f"Cancelled, but the pod did not confirm that it stopped the job. {MAY_RUN}"
LOST_SUBMIT = ("ComfyUI did not confirm that it got this job, and it may still have run. BlockFlow did not send "
               "it again. Check the queue and the outputs in ComfyUI before you run it again.")
LOST_JOB = ("ComfyUI no longer has this job. It was probably restarted. The job was not sent again; run it again "
            "to start a new one.")
NOT_SENT = "BlockFlow restarted before this job was sent to ComfyUI. It was not sent; run it again."
OTHER_POD = ("BlockFlow restarted, and the saved pod is not the one this job was sent to, so it was not followed. "
             f"{MAY_RUN}")
DAMAGED = f"BlockFlow restarted and could not read this job's record, so it was not followed. {MAY_RUN}"
CRASHED = "Something went wrong while running this job. The type of error is in the BlockFlow server log."

_ERROR_KIND: Mapping[str, ErrorKind] = {
    "timeout": ErrorKind.TIMEOUT, "unreachable": ErrorKind.NETWORK, "redirect": ErrorKind.NETWORK,
    "too_large": ErrorKind.MALFORMED_RESPONSE, "malformed": ErrorKind.MALFORMED_RESPONSE,
}
_INPUT_EXTENSIONS: Mapping[str, frozenset[str]] = {
    "image": frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}),
    "video": frozenset({".mp4", ".webm", ".mov", ".mkv"}),
    "audio": frozenset({".mp3", ".wav", ".m4a", ".flac", ".ogg", ".aac"}),
}
_WORKFLOW_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")
_CLIENT_ID = re.compile(r"[0-9a-f]{32}")
_CHARACTER_ID = re.compile(r"char_[0-9a-f]{32}")


# ------------------------------------------------------------------ submit


class RunRefused(Exception):
    """No job was made. ``kind``: validation, conflict, changed, not_configured,
    invalid_connection or not_ready (with ``readiness``)."""

    def __init__(self, kind: str, message: str, *, issues: Sequence[Mapping[str, Any]] = (),
                 readiness: Mapping[str, Any] | None = None) -> None:
        super().__init__(message)
        self.kind = kind
        self.message = message
        self.issues = [dict(i) for i in issues]
        self.readiness = readiness


@dataclass(frozen=True)
class Target:
    """What is needed to follow a job. Never stored as it is: it has the pod."""

    pod: Pod
    prompt_id: str
    client_id: str
    node: str
    kind: str
    stages: Mapping[str, str]


@dataclass(frozen=True)
class Plan:
    target: Target
    manifest: Manifest
    inputs: Mapping[str, str | list[str]]
    settings: Mapping[str, Any]
    loras: Sequence[Mapping[str, Any]]
    client_request_id: str | None
    mcp: Mapping[str, Any] | None = None  # what backend/mcp_runs.py needs: an MCP job has no saved flow

    def record(self) -> dict[str, Any]:
        specs = self.manifest.inputs
        return {
            **(self.mcp or {}),
            # The prompt and files as sent, for Artifacts (backend/sent_details.py) and MCP runs.
            "prompt": next((self.inputs.get(s.name) for s in specs if s.kind == "text"), None) or "",
            "references": [{"kind": s.kind, "local": file} for s in specs if s.kind != "text"
                           for file in files_of(self.inputs.get(s.name))],
            "workflow_id": self.manifest.id,
            "workflow_version": self.manifest.version,
            "workflow_title": self.manifest.title,
            "inputs": dict(self.inputs),
            "settings": dict(self.settings),
            "loras": [dict(lora) for lora in self.loras],
            "client_request_id": self.client_request_id,
            "client_id": self.target.client_id,
            "pod_fingerprint": self.target.pod.fingerprint,
            "output": {"node": self.target.node, "kind": self.target.kind},
            "stages": dict(self.target.stages),
        }


def _issue(field: str, code: str, message: str) -> dict[str, Any]:
    """The shape of the other generation routes."""
    return {"code": code, "severity": "error", "field": field, "message": message, "limit": None, "actual": None}


def _invalid(issues: list[dict[str, Any]]) -> RunRefused:
    return RunRefused("validation", " ".join(i["message"] for i in issues), issues=issues)


def _named(group: str, issues: Sequence[Issue]) -> list[dict[str, Any]]:
    return [_issue(f"{group}.{i.field}" if i.field else group, i.code, i.message) for i in issues]


@dataclass(frozen=True)
class Checked:
    """A request that passed every check, on the one pod it was checked on."""

    pod: Pod
    readiness: readiness.Readiness
    manifest: Manifest
    inputs: Mapping[str, str | list[str]]
    settings: Mapping[str, Any]
    loras: Sequence[Mapping[str, Any]]


def _parse(payload: Any) -> tuple[str, str | None]:
    """(workflow id, client_request_id), or raises ``RunRefused``."""
    if not isinstance(payload, dict):
        raise _invalid([_issue("", "invalid", "Send the run as a JSON object.")])
    loras = payload.get("loras")
    # Refused here to name the field: these cannot be stored, or sent in a reply.
    issues = [_issue(f"loras.{i}.strength", "out_of_range", f"LoRA {i + 1}: the strength must be a finite number.")
              for i, lora in enumerate(loras if isinstance(loras, list) else [])
              if isinstance(lora, dict) and isinstance(lora.get("strength"), float)
              and not math.isfinite(lora["strength"])]
    if issues:
        raise _invalid(issues)
    try:
        json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
    except (ValueError, RecursionError):  # NaN, or text that is not valid Unicode
        raise _invalid([_issue("", "invalid", "The run has a value that cannot be stored.")]) from None
    workflow_id, request_id = payload.get("workflow_id"), payload.get("client_request_id")
    if not isinstance(workflow_id, str) or not _WORKFLOW_ID.fullmatch(workflow_id):
        issues.append(_issue("workflow_id", "invalid", "Choose a workflow."))
    if request_id is not None and (not isinstance(request_id, str) or not request_id.strip()
                                   or len(request_id) > MAX_CLIENT_REQUEST_ID):
        issues.append(_issue("client_request_id", "invalid",
                             f"'client_request_id' must be text of at most {MAX_CLIENT_REQUEST_ID} characters."))
    issues += [_issue(name, "invalid", f"'{name}' must be text.") for name in ("pod", "digest")
               if not isinstance(payload.get(name), str | None)]
    if issues:
        raise _invalid(issues)
    return workflow_id, request_id.strip() if request_id else None


def _origin(payload: Mapping[str, Any]) -> tuple[str, dict[str, Any]]:
    """(the job's source, the label and character of its run), or raises
    ``RunRefused``. The rules are those of ``byok.service``."""
    source, label, character = payload.get("source"), payload.get("label"), payload.get("character_id")
    source = "pipeline" if source is None else source
    issues = []
    if source not in job_store.JOB_SOURCES:
        issues.append(_issue("source", "invalid", f"'source' must be one of {', '.join(job_store.JOB_SOURCES)}."))
    if label is not None and (not isinstance(label, str) or not label.strip() or len(label) > MAX_RUN_LABEL):
        issues.append(_issue("label", "invalid",
                             f"'label' must be a non-empty string of at most {MAX_RUN_LABEL} characters."))
    if character is not None and not (isinstance(character, str) and _CHARACTER_ID.fullmatch(character)):
        issues.append(_issue("character_id", "invalid", "'character_id' must be a character id (char_...)."))
    if issues:
        raise _invalid(issues)
    run = {"label": label.strip() if label else None, "character_id": character}
    return source, {k: v for k, v in run.items() if v is not None}


def _mcp_record(checked: "Checked", run: Mapping[str, Any]) -> dict[str, Any]:
    """``chosen_settings`` has no drawn seed, so a restored flow draws a new one. The prompt and
    references are in every job's record (``Plan.record``)."""
    return {**run, "chosen_settings": dict(checked.settings)}


def _existing(workflow_id: str, request_id: str | None) -> dict[str, Any] | None:
    """The active job of the same click, as in ``byok.service``."""
    job = job_store.get_store().find_active_by_client_request_id(request_id) if request_id else None
    if job is not None and (job["provider"], job["model"]) != (PROVIDER, workflow_id):
        raise RunRefused("conflict", "This client_request_id is already used by another running job. "
                                     "Use a new id for a different request.")
    return job


def _media_file(value: str, kind: str) -> Path:
    """The file for one reference, or raises ``LocalFileError``. Only files
    under the output folders can be read, and nothing is downloaded."""
    try:
        path = references.resolve_local(value)
        is_file = path.is_file()
    except (references.UnsafePathError, OSError, ValueError):
        raise LocalFileError(f"The {kind} must be a file in BlockFlow's output folder.") from None
    if not is_file:
        raise LocalFileError(f"The {kind} file no longer exists. Add it again.")
    if path.suffix.lower() not in _INPUT_EXTENSIONS[kind]:
        raise LocalFileError(f"The {kind} file is not a type ComfyUI reads.")
    return path


def _checked_inputs(manifest: Manifest, raw: Any,
                    pending: Sequence[str]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    if not isinstance(raw, dict):
        return {}, _named("inputs", validate_inputs(manifest, raw))
    values, issues, too_many = dict(raw), [], set()
    for spec in manifest.inputs:
        value = values.get(spec.name)
        if spec.kind == "text" or spec.max > 1 or not isinstance(value, list):
            continue
        if len(value) <= 1:
            values[spec.name] = value[0] if value else None  # an empty list is a missing input
        else:
            too_many.add(spec.name)
            issues.append(_issue(f"inputs.{spec.name}", "too_many", f"This workflow takes one {spec.kind}."))
    known = {spec.name for spec in manifest.inputs}
    if not known.issuperset(pending):
        issues.append(_issue("pending_inputs", "unknown", "This workflow has no such input."))
    if any(raw.get(name) is not None for name in pending):
        issues.append(_issue("pending_inputs", "invalid", "An input that has a value can't also come later."))
    issues += _named("inputs", [i for i in validate_inputs(manifest, values, pending) if i.field not in too_many])
    if not issues:
        for spec in manifest.inputs:
            if spec.kind == "text":
                continue
            try:
                for value in files_of(values.get(spec.name)):
                    _media_file(value, spec.kind)
            except LocalFileError as err:
                issues.append(_issue(f"inputs.{spec.name}", "invalid_file", str(err)))
    return {k: v for k, v in values.items() if v is not None}, issues


def _check_run(payload: Mapping[str, Any], workflow_id: str, pending: Sequence[str] = ()) -> Checked:
    """Every check of a parsed request, for ``submit`` and ``validate`` alike.
    It reads the connection once, only reads from the pod and changes nothing.
    ``pending``: the inputs that may still be missing."""
    saved = connection.load()
    if saved.pod is None:
        if saved.status is RemoteConnectionStatus.INVALID:
            raise RunRefused("invalid_connection", INVALID_CONNECTION)
        raise RunRefused("not_configured", NOT_CONFIGURED)
    expected_pod, expected_digest = payload.get("pod"), payload.get("digest")
    if expected_pod is not None and expected_pod != saved.pod.key:
        raise RunRefused("changed", CHANGED)
    result = readiness.check(PodClient(saved.pod, transport), workflow_id)
    manifest = result.manifest
    if expected_digest is not None:
        # Not found means that every workflow was read. A pod that could not be read shows no change.
        gone = result.status is RemoteReadinessStatus.UNAVAILABLE
        if gone or (manifest is not None and manifest.digest != expected_digest):
            raise RunRefused("changed", CHANGED)
    if result.status is not RemoteReadinessStatus.READY or manifest is None:
        raise RunRefused("not_ready", result.message or "The pod is missing something this workflow needs.",
                         readiness=result.public(workflow_id))

    inputs, issues = _checked_inputs(manifest, payload.get("inputs"), pending)
    issues += _named("settings", validate_controls(manifest, payload.get("settings")))
    loras = payload.get("loras", [])
    issues += _named("loras", validate_loras(manifest, frozenset(result.loras or ()), loras))
    if issues:
        raise _invalid(issues)
    return Checked(saved.pod, result, manifest, inputs, payload["settings"], loras)


def validate(payload: Any) -> dict[str, Any]:
    """The readiness of a run that would be accepted now, else raises
    ``RunRefused`` as ``submit`` does, which repeats every check. Makes no job,
    sends nothing and draws no seed. Call it in a worker thread."""
    pending: Any = []
    if isinstance(payload, dict):
        pending = payload.get("pending_inputs", [])
        payload = {k: v for k, v in payload.items() if k not in ("pending_inputs", "client_request_id")}
    workflow_id, _ = _parse(payload)
    if (not isinstance(pending, list) or not all(isinstance(name, str) for name in pending)
            or len(set(pending)) != len(pending)):
        raise _invalid([_issue("pending_inputs", "invalid", "'pending_inputs' must be a list of different names.")])
    return _check_run(payload, workflow_id, pending).readiness.public(workflow_id)


def submit(payload: Any) -> dict[str, Any]:
    """Waits on the pod for its readiness check: call it in a worker thread."""
    workflow_id, request_id = _parse(payload)
    source, run = _origin(payload)
    if "pending_inputs" in payload:
        raise _invalid([_issue("pending_inputs", "unknown", "A run needs all its inputs: 'pending_inputs' is only "
                                                            "for the check before it.")])
    existing = _existing(workflow_id, request_id)
    if existing is not None:
        return existing

    checked = _check_run(payload, workflow_id)
    manifest = checked.manifest
    settings = dict(checked.settings)
    for control in manifest.controls:
        if isinstance(control, SeedControl) and settings.get(control.name) is None:
            settings[control.name] = choose_seed(control.min, control.max)

    plan = Plan(Target(checked.pod, str(uuid.uuid4()), uuid.uuid4().hex, manifest.output.node, manifest.output.kind,
                       manifest.stages), manifest, checked.inputs, settings, checked.loras, request_id,
                _mcp_record(checked, run) if source == MCP_SOURCE else None)
    with _submit_lock:
        existing = _existing(workflow_id, request_id)  # the same click, checked meanwhile
        if existing is not None:
            return existing
        job = job_store.get_store().create_job(source=source, provider=PROVIDER, model=manifest.id, mode=MODE,
                                               request=plan.record(), message="Queued")
        _start(job["job_id"], plan)
    return job


def _start(job_id: str, plan: Plan) -> None:
    run = _Run(job_id, plan.target, RunState.PREPARING, clock() + JOB_TIMEOUT_S)
    _dispatch(job_id, lambda: run.start(plan))


# ------------------------------------------------------------------ workers

_submit_lock = threading.Lock()
_state_lock = threading.Lock()
_executor: ThreadPoolExecutor | None = None
_futures: dict[str, Future] = {}


def _dispatch(job_id: str, fn: Callable[[], None]) -> bool:
    """Run ``fn`` on the pool, once at a time per job."""
    global _executor

    def run() -> None:
        try:
            fn()
        finally:
            with _state_lock:
                _futures.pop(job_id, None)

    # Registered under the lock that the worker's cleanup takes.
    with _state_lock:
        if job_id in _futures:
            return False
        if _executor is None:
            _executor = ThreadPoolExecutor(max_workers=MAX_WORKERS, thread_name_prefix="remote-comfyui")
        _futures[job_id] = _executor.submit(run)
    return True


def wait_for_job(job_id: str, timeout: float | None = None) -> dict[str, Any] | None:
    with _state_lock:
        future = _futures.get(job_id)
    if future is not None:
        try:
            future.result(timeout=timeout)
        except FutureTimeout:
            pass
    return job_store.get_store().get_job(job_id)


def shutdown(wait: bool = True) -> None:
    global _executor
    with _state_lock:
        pool, _executor = _executor, None
    if pool is not None:
        pool.shutdown(wait=wait)
    with _state_lock:
        _futures.clear()


# ------------------------------------------------------------------ one job


class _Cancelled(Exception):
    """The user cancelled the job."""


class _Failed(Exception):
    def __init__(self, kind: ErrorKind, message: str) -> None:
        super().__init__(message)
        self.kind = kind
        self.message = message


class _Run:
    def __init__(self, job_id: str, target: Target, state: RunState, deadline: float) -> None:
        self.job_id = job_id
        self.target = target
        self.state = state
        self.deadline = deadline  # on ``clock``
        self.store = job_store.get_store()
        self.progress = Throttle(self._write_step, monotonic)
        self.reader = Reader(target.prompt_id, target.stages)
        self.saved: list[Path] = []
        self._checked_at = float("-inf")
        self._socket: live.LiveSocket | None = None
        self._reconnect_at = float("-inf")
        self._reconnect_wait = RECONNECT_FIRST_S
        self._live = False  # the socket has reported a stage

    # ---- entry points

    def start(self, plan: Plan) -> None:
        self._guard(lambda: self._send(plan))

    def resume(self) -> None:
        def follow() -> None:
            self._update(status=JobStatus.RUNNING, message="Reconnecting to ComfyUI", progress=None)
            self._follow()

        self._guard(follow)

    def _guard(self, work: Callable[[], None]) -> None:
        """However ``work`` ends, the job ends with it."""
        try:
            try:
                work()
            except _Cancelled:
                self._finish_cancel()
            except _Failed as err:
                self._fail(err.kind, err.message)
            except PodError as err:
                self._fail(_ERROR_KIND[err.kind], err.message)
        except _Cancelled:  # cancelled while it was failing
            self._finish_cancel()
        except Exception as exc:  # noqa: BLE001 - never leave a job running; its text could hold the address
            logger.error("remote ComfyUI job %s crashed while %s (%s)", self.job_id, self.state, type(exc).__name__)
            sent = self.state not in (RunState.PREPARING, RunState.DOWNLOADING)
            self._discard()
            message = f"{CRASHED} {MAY_RUN}" if sent else CRASHED
            job = self.store.update_job(self.job_id, status=JobStatus.FAILED, message=message, progress=None,
                                        error={"kind": ErrorKind.PROVIDER_FAILURE, "message": message})
            if job["status"] == JobStatus.CANCELLED and sent:
                self.store.annotate(self.job_id, message=CANCEL_UNCONFIRMED)
        finally:
            self._close_socket()

    # ---- the job's record

    def _move(self, event: RunEvent) -> None:
        self.state = next_run(self.state, event)

    def _update(self, **fields: Any) -> None:
        job = self.store.update_job(self.job_id, **fields)
        if job["status"] == JobStatus.CANCELLED:
            raise _Cancelled

    def _write_step(self, step: Step) -> None:
        self._update(message=step.message, progress=step.fraction)

    def _show(self, stage: str) -> None:
        """Write what is waiting, then ``stage``: for work that does not return soon."""
        self.progress.put(Step(stage))
        self.progress.drain(self._pause)

    def _check(self) -> None:
        self._checked_at = monotonic()
        if self.store.is_cancel_requested(self.job_id):
            raise _Cancelled

    def _check_sometimes(self) -> None:
        if monotonic() - self._checked_at >= CANCEL_CHECK_S:
            self._check()

    def _pause(self, seconds: float) -> None:
        """Sleep, and notice a cancel soon."""
        until = monotonic() + seconds
        while (remaining := until - monotonic()) > 0:
            self._check_sometimes()
            sleep(min(remaining, CANCEL_CHECK_S))

    def _fail(self, kind: ErrorKind, message: str) -> None:
        job = self.store.update_job(self.job_id, status=JobStatus.FAILED, message=message, progress=None,
                                    error={"kind": kind, "message": message})
        self._discard()
        if job["status"] == JobStatus.CANCELLED:
            raise _Cancelled
        self._move(RunEvent.FAIL)

    def _discard(self) -> None:
        for path in self.saved:
            try:
                path.unlink(missing_ok=True)
            except OSError as exc:
                logger.warning("remote ComfyUI job %s: could not remove a discarded output (%s)", self.job_id,
                               type(exc).__name__)
        self.saved.clear()

    def _client(self, budget_s: float = POLL_BUDGET_S) -> PodClient:
        return PodClient(self.target.pod, transport, budget_s=budget_s, clock=monotonic)

    # ---- sending

    def _send(self, plan: Plan) -> None:
        self._update(status=JobStatus.RUNNING, message="Preparing")
        graph = copy.deepcopy(dict(plan.manifest.api))
        client, deadline = self._client(UPLOAD_BUDGET_S), monotonic() + UPLOAD_BUDGET_S
        # Each list is replaced, also by an empty one: nothing the author left there runs.
        lists: dict[str, list[dict[str, Any]]] = {i.node: [] for i in plan.manifest.inputs if i.references}
        # By kind, as in a list: images, videos, then audio.
        for spec in sorted(plan.manifest.inputs, key=lambda i: INPUT_KINDS.index(i.kind)):
            value = plan.inputs.get(spec.name)
            if spec.kind == "text":
                if value is not None:
                    graph[spec.node]["inputs"][spec.input] = value
                continue
            files = files_of(value)
            for n, file in enumerate(files, start=1):
                self._show(f"Uploading {spec.kind}" if len(files) == 1
                           else f"Uploading {spec.kind} {n} of {len(files)}")
                name = self._upload(client, deadline, file, spec.kind)
                if not spec.references:
                    graph[spec.node]["inputs"][spec.input] = name
                elif spec.kind == "video":  # its soundtrack would take the first <Audio n> numbers
                    lists[spec.node].append({"kind": "video", "file": name, "use_soundtrack": False})
                else:
                    lists[spec.node].append({"kind": spec.kind, "file": name})
        for node_id, entries in lists.items():
            graph[node_id]["inputs"][REFERENCES_INPUT] = json.dumps({"references": entries})
        for control in plan.manifest.controls:
            value = plan.settings[control.name]
            graph[control.node]["inputs"][control.input] = (
                control.graph_value(value) if isinstance(control, SelectControl) else value)
        if plan.manifest.loras:
            node = graph[plan.manifest.loras.node]
            # Nothing the author left there runs, in any letter case.
            node["inputs"] = {k: v for k, v in node["inputs"].items() if not is_lora_key(k)} | {
                f"lora_{i}": {"on": True, "lora": lora["name"], "strength": lora["strength"]}
                for i, lora in enumerate(plan.loras, start=1)}

        # Stored before the POST, so whatever happens next the job can be found.
        self._update(remote_job_id=self.target.prompt_id, remote_status=SENDING, message="Sending to ComfyUI",
                     progress=None)
        self._check()
        self._move(RunEvent.SEND)
        outcome = comfy.submit(self._client(comfy.SUBMIT_TIMEOUT_S), graph, self.target.prompt_id,
                               self.target.client_id)
        match outcome:
            case comfy.Accepted():
                self._accepted()
            case comfy.Uncertain():
                self._move(RunEvent.LOSE_REPLY)
            case comfy.Refused():
                raise _Failed(ErrorKind.VALIDATION, self._refused_message(outcome.nodes, plan.manifest))
            case comfy.OtherId():
                stopped = outcome.prompt_id is not None and self._stop(outcome.prompt_id, known=True) is not None
                message = ("ComfyUI used a different job id than BlockFlow asked for, so the job cannot be "
                           "followed. This ComfyUI version is not supported. ")
                raise _Failed(ErrorKind.UNSUPPORTED,
                              message + ("The job was stopped on the pod." if stopped else MAY_RUN))
            case _:
                assert_never(outcome)
        self._follow()

    def _upload(self, client: PodClient, deadline: float, value: str, kind: str) -> str:
        def check() -> None:
            self._check_sometimes()
            if monotonic() >= deadline:
                raise PodError("timeout")

        try:
            path = _media_file(value, kind)  # again: it may have changed since the submit
            name = f"blockflow_{uuid.uuid4().hex}{path.suffix.lower()}"
            client.upload_input(path, name, check)
        except LocalFileError as err:
            raise _Failed(ErrorKind.VALIDATION, str(err)) from None
        self._check()
        return name

    def _refused_message(self, nodes: Sequence[str], manifest: Manifest) -> str:
        """Only names from the manifest that was checked, never from the reply."""
        names = dict.fromkeys(
            manifest.stages.get(n) or shown(manifest.api[n]["class_type"], self.target.pod)
            for n in nodes if n in manifest.api)
        where = f" Check: {', '.join(list(names)[:5])}." if names else ""
        return f"ComfyUI did not accept this workflow, so nothing was queued.{where}"

    def _accepted(self) -> None:
        self._move(RunEvent.ACCEPT)
        self._update(remote_status=SUBMITTED)

    # ---- following

    def _follow(self) -> None:
        """Until ComfyUI finishes, the job is lost, or the time is over."""
        answered_at = monotonic()
        absent = 0
        next_poll = answered_at
        while True:
            if monotonic() >= next_poll:
                late = clock() >= self.deadline
                try:
                    found = comfy.find(self._client(), self.target.prompt_id)
                except PodError as err:
                    self._check()
                    if monotonic() - answered_at >= CONTACT_GRACE_S:
                        raise self._lost_contact(err) from None
                else:
                    self._check()
                    answered_at = monotonic()
                    absent = absent + 1 if found.place is Place.ABSENT else 0
                    if self.state is RunState.CONFIRMING:
                        if absent >= CONFIRM_CHECKS:
                            raise _Failed(ErrorKind.NETWORK, LOST_SUBMIT)
                    elif absent >= ABSENT_CHECKS:
                        raise _Failed(ErrorKind.PROVIDER_FAILURE, LOST_JOB)
                    if self._read_place(found):
                        return
                    if late:  # only after a lookup shows that it has not finished
                        self._expire()
                        return
                next_poll = monotonic() + POLL_S
            self.progress.flush()
            if self._listen(min(CANCEL_CHECK_S, max(0.0, next_poll - monotonic()))):
                next_poll = monotonic()
            self._check_sometimes()

    def _lost_contact(self, err: PodError) -> _Failed:
        minutes = round(CONTACT_GRACE_S / 60)
        tail = LOST_SUBMIT if self.state is RunState.CONFIRMING else MAY_RUN
        return _Failed(_ERROR_KIND[err.kind], f"ComfyUI did not answer for {minutes} minutes. {tail}")

    def _read_place(self, found: comfy.Found) -> bool:
        """True when the job has ended and everything is done."""
        if found.place is Place.ABSENT:
            return False
        if self.state is RunState.CONFIRMING:
            self._accepted()
        match found.place:
            case Place.QUEUED | Place.RUNNING:
                if not self._live:
                    self.progress.put(Step("Queued in ComfyUI" if found.place is Place.QUEUED
                                           else "Running in ComfyUI"))
                return False
            case Place.FINISHED:
                self._finished(found.entry)
                return True
            case _:
                assert_never(found.place)

    def _listen(self, seconds: float) -> bool:
        """Wait for at most one message. True when the job may have ended."""
        if self._socket is None and self.state is RunState.FOLLOWING and monotonic() >= self._reconnect_at:
            try:
                self._socket = open_socket(f"wss://{self.target.pod.host}/ws?clientId={self.target.client_id}")
            except SocketClosed:
                self._back_off()
        if self._socket is None:
            if seconds > 0:
                sleep(seconds)
            return False
        try:
            message = self._socket.recv(seconds)
        except SocketIdle:
            return False
        except SocketClosed:
            self._close_socket()
            self._back_off()
            return True  # it may have ended while the socket was down
        self._reconnect_wait = RECONNECT_FIRST_S
        step = self.reader.read(message)
        if isinstance(step, Step):
            self._live = True
            self.progress.put(step)
            return False
        return step == live.CHECK_NOW

    def _back_off(self) -> None:
        self._reconnect_at = monotonic() + self._reconnect_wait
        self._reconnect_wait = min(RECONNECT_MAX_S, self._reconnect_wait * 2)

    def _close_socket(self) -> None:
        found, self._socket = self._socket, None
        if found is not None:
            found.close()

    # ---- endings

    def _finished(self, entry: Mapping[str, Any]) -> None:
        self._close_socket()
        self.progress.drain(self._pause)
        try:
            files = comfy.read_result(entry, self.target.node, self.target.kind)
        except comfy.ResultError as err:
            raise _Failed(ErrorKind.PROVIDER_FAILURE, str(err)) from None
        except comfy.ExecutionEnded as err:
            raise _Failed(ErrorKind.PROVIDER_FAILURE, self._ended_message(err.reason)) from None

        self._move(RunEvent.FINISH)
        kind = self.target.kind
        folder = references.output_root() / OUTPUT_SUBDIR
        for index, file in enumerate(files, start=1):
            self._show(f"Downloading {kind}" if len(files) == 1 else f"Downloading {kind} {index} of {len(files)}")
            try:
                self.saved.append(download.save(
                    self.target.pod, transport, file, kind, folder, f"{self.job_id}_{index}",
                    check=self._check_sometimes, sleep=self._pause, monotonic=monotonic))
            except download.DownloadError as err:
                raise _Failed(ErrorKind.PROVIDER_FAILURE, str(err)) from None

        # The pod's own address for a file is never stored.
        urls = [f"/outputs/{OUTPUT_SUBDIR}/{quote(path.name)}" for path in self.saved]
        self._update(status=JobStatus.COMPLETED, error=None, message="Done", progress=None,
                     outputs=[{"kind": kind, "url": url, "local_url": url} for url in urls])
        self.saved.clear()  # they belong to the finished job now
        self._move(RunEvent.SAVE)

    def _ended_message(self, reason: comfy.Interrupted | comfy.ExecutionFailed) -> str:
        match reason:
            case comfy.Interrupted():
                return "This job was stopped in ComfyUI."
            case comfy.ExecutionFailed(node=node, out_of_memory=out_of_memory):
                if out_of_memory:
                    return "The pod ran out of GPU memory while running this workflow."
                stage = self.target.stages.get(node) if node else None
                return (f'ComfyUI stopped with an error during "{stage}". See its log on the pod.' if stage
                        else "ComfyUI stopped with an error. See its log on the pod.")
            case _:
                assert_never(reason)

    def _stop(self, prompt_id: str, *, known: bool) -> comfy.Found | None:
        """Stop one prompt on the pod. Returns the lookup that confirmed that
        it has ended, or None. ``known``: ComfyUI is known to have had it.
        Otherwise the request can still be on its way, so finding nothing
        proves nothing. Asks again only while the pod still has it."""
        ask, missing = True, 0
        for attempt in range(CANCEL_TRIES):
            if attempt:
                sleep(CANCEL_WAIT_S)
            try:
                if ask:
                    known = comfy.cancel(self._client(), prompt_id) or known
                    ask = False
                found = comfy.find(self._client(), prompt_id)
            except PodError:
                missing = 0
                continue
            match found.place:
                case Place.FINISHED:
                    return found
                case Place.QUEUED | Place.RUNNING:
                    known = ask = True
                    missing = 0
                case Place.ABSENT:
                    missing += 1
                    if known and missing >= 2:
                        return found
                case _:
                    assert_never(found.place)
        return None

    def _expire(self) -> None:
        known = self.state is RunState.FOLLOWING
        self._move(RunEvent.EXPIRE)
        self._close_socket()
        ended = self._stop(self.target.prompt_id, known=known)
        if ended is not None and ended.place is Place.FINISHED and not self._was_interrupted(ended.entry):
            self._finished(ended.entry)
            return
        minutes = round(JOB_TIMEOUT_S / 60)
        message = (f"BlockFlow stopped waiting after {minutes} minutes and asked ComfyUI to stop this job. {MAY_RUN}")
        self._update(status=JobStatus.TIMED_OUT, message=message, progress=None,
                     error={"kind": ErrorKind.TIMEOUT, "message": message})
        self._move(RunEvent.STOP_ENDED)

    def _was_interrupted(self, entry: Mapping[str, Any]) -> bool:
        try:
            comfy.read_result(entry, self.target.node, self.target.kind)
        except comfy.ExecutionEnded as err:
            return isinstance(err.reason, comfy.Interrupted)
        except comfy.ResultError:
            pass  # ``_finished`` reports it
        return False

    def _finish_cancel(self) -> None:
        """The store already says CANCELLED; stop the job and say what happened."""
        before = self.state
        self._close_socket()
        self._discard()
        self._move(RunEvent.CANCEL)
        if self.state is RunState.CANCELLING:
            stopped = self._stop(self.target.prompt_id, known=before in (RunState.FOLLOWING, RunState.EXPIRING))
            message = "Cancelled. The job was stopped on the pod." if stopped is not None else CANCEL_UNCONFIRMED
            self._move(RunEvent.STOP_ENDED)
        elif before is RunState.DOWNLOADING:
            message = "Cancelled. ComfyUI had already finished; BlockFlow did not keep the result."
        else:
            message = "Cancelled. Nothing was sent to ComfyUI's queue."
        self.store.annotate(self.job_id, message=message)


# ------------------------------------------------------------------ resume


def resume_pending() -> dict[str, list[str]]:
    """After a restart: follow the jobs that may be on the saved pod, and fail
    the others without contacting any pod. Never submits."""
    store = job_store.get_store()
    saved = connection.load()
    summary: dict[str, list[str]] = {"failed": [], "resumed": []}
    jobs = [j for j in store.iter_jobs(statuses=sorted(job_store.ACTIVE_STATUSES)) if j["provider"] == PROVIDER]
    for job in reversed(jobs):  # oldest first
        job_id = job["job_id"]
        with _state_lock:
            if job_id in _futures:
                continue
        target = _stored_target(job, saved.pod)
        if isinstance(target, str):
            store.update_job(job_id, status=JobStatus.FAILED, message=target, progress=None,
                             error={"kind": ErrorKind.INTERRUPTED, "message": target})
            summary["failed"].append(job_id)
            continue
        state = RunState.FOLLOWING if job.get("remote_status") == SUBMITTED else RunState.CONFIRMING
        # ``created_at`` is wall-clock time, and so is ``clock``.
        elapsed = max(0.0, clock() - float(job["created_at"]))
        run = _Run(job_id, target, state, clock() + max(0.0, JOB_TIMEOUT_S - elapsed))
        if _dispatch(job_id, run.resume):
            summary["resumed"].append(job_id)
    return summary


def _stored_target(job: Mapping[str, Any], pod: Pod | None) -> Target | str:
    """The target of a stored job, or why it cannot be followed."""
    prompt_id = job.get("remote_job_id")
    if not prompt_id:
        return NOT_SENT
    request = job["request"]
    if pod is None or request.get("pod_fingerprint") != pod.fingerprint:
        return OTHER_POD
    client_id, output, stages = request.get("client_id"), request.get("output"), request.get("stages")
    if (not comfy.is_prompt_id(prompt_id) or not isinstance(client_id, str) or not _CLIENT_ID.fullmatch(client_id)
            or not isinstance(output, dict) or not isinstance(output.get("node"), str)
            or output.get("kind") not in OUTPUT_KINDS
            or not isinstance(stages, dict) or not all(isinstance(v, str) for v in stages.values())):
        return DAMAGED
    return Target(pod, prompt_id, client_id, output["node"], output["kind"], stages)
