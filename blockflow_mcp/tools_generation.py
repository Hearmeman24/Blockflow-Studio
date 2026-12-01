"""Tool group: validate, estimate and run generations (/api/generation/*).

`validate_generation` and `estimate_cost` never spend anything. `generate`
and `generate_batch` spend the user's provider credits, guarded by each
request's estimate (the same checks for both):

- No estimate (the price list does not cover the request) -> refused unless
  `allow_unknown_cost` is true.
- `max_cost_usd` set and the estimate is above it -> refused. The estimate's
  `usd_equivalent` is compared (or its amount when the unit is already USD);
  an estimate without a USD value counts as unknown.
- The user's MCP budget (hour, day, month) is enforced by the backend when the
  job is submitted (``budget_exceeded``, ``budget_unknown_cost`` or
  ``budget_unavailable``): nothing is created or sent.
"""

import math
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from enum import StrEnum
from typing import Any

from blockflow_mcp import character_lookup as lookup
from blockflow_mcp import references as reference_input
from blockflow_mcp import tools_jobs
from blockflow_mcp.client import BackendError, ToolFailure, _is_secret_name, checked, failure_result, get_client, tool

SOURCE = "mcp"
MAX_BATCH_ITEMS = 20  # backend/byok/service.py has the same limit
ITEM_FIELDS = ("prompt", "references", "character", "label")


class GenerateStage(StrEnum):
    """How far `generate` or `generate_batch` got: every result carries it as
    `stage`. Before `submit` nothing was sent; from the end of `submit` a job
    exists and every result carries its `job_id` (a batch: its `job_ids`).
    `generate_batch` never waits."""

    VALIDATE = "validate"
    ESTIMATE = "estimate"
    SUBMIT = "submit"
    WAIT = "wait"


def _after_job_hint(job_id: str) -> str:
    return (f"Do not call generate again: job {job_id} exists and may already be spending credits. Use "
            f"job_status or wait_for_jobs with job_id {job_id} to follow it.")


_MAYBE_SUBMITTED_HINT = ("Do not call generate again yet: the job may have been created and may be spending "
                         "credits. Check list_jobs with source \"mcp\" (or the Artifacts page) first.")


def _maybe_submitted(exc: Exception) -> bool:
    """A submit failure after which the job may exist anyway: the request may
    have reached the backend (timeout, dropped connection, unreadable or 5xx
    reply, or a reply without a job). A JSON refusal (4xx) or a refused
    connection proves it does not."""
    if isinstance(exc, BackendError):
        return exc.may_have_arrived
    if isinstance(exc, ToolFailure):
        return (exc.result["error"].get("status") or 0) >= 500
    return True


def _check_shared(provider: str, model: str, mode: str, settings: dict[str, Any] | None) -> None:
    for name, value in (("provider", provider), ("model", model), ("mode", mode)):
        if not isinstance(value, str) or not value.strip():
            raise ToolFailure("missing_field", f"'{name}' is required.")
    if settings is not None and not isinstance(settings, dict):
        raise ToolFailure("invalid_settings", "'settings' must be an object of {key: value}.")
    secret = [k for k in (settings or {}) if isinstance(k, str) and _is_secret_name(k)]
    if secret:
        raise ToolFailure("key_in_request", "API keys are never accepted here; BlockFlow uses the keys saved in "
                                            "its Settings.", fields=secret)


def build_request(provider: str, model: str, mode: str, prompt: str | None, duration: int | None,
                  resolution: str | None, aspect_ratio: str | None, settings: dict[str, Any] | None,
                  refs: list[dict[str, Any]] | None) -> dict[str, Any]:
    """The backend request body (files referenced by path are copied in first)."""
    _check_shared(provider, model, mode, settings)
    params: dict[str, Any] = {"settings": dict(settings or {})}
    if prompt:
        params["prompt"] = prompt
    if duration is not None:
        # Whole seconds go as integers: the backend does not price 5.0 like 5.
        is_whole = isinstance(duration, float) and duration.is_integer()
        params["duration"] = int(duration) if is_whole else duration
    if resolution:
        params["resolution"] = resolution
    if aspect_ratio:
        params["aspect_ratio"] = aspect_ratio
    return {"provider": provider.strip(), "model": model.strip(), "mode": mode.strip(), "params": params,
            "references": reference_input.normalize_references(get_client(), refs)}


_LIST_MODELS = "Use list_models to see the models, and the providers and modes of each."
_GET_MODEL = "Use get_model to see what this model accepts."
# The next step for a validation issue. The backend's messages are shared with
# the app's own pages, so what only an MCP client can do is added here.
_HINTS = {
    "unknown_model": _LIST_MODELS, "unknown_provider": _LIST_MODELS, "unknown_mode": _LIST_MODELS,
    "model_not_offered": _LIST_MODELS, "mode_unsupported": _LIST_MODELS,
    "unknown_setting": _GET_MODEL, "invalid_setting": _GET_MODEL, "unknown_parameter": _GET_MODEL,
    "media_kind_not_accepted": _GET_MODEL,
    "reference_missing_local": "Check the path: /outputs/... must name a file in the BlockFlow output folder.",
}
_FRAME_CODES = {"invalid_reference_role", "first_frame_required", "last_frame_not_supported", "duplicate_frame"}


def _hint(code: Any, mode: str) -> str | None:
    if code in _FRAME_CODES:
        return reference_input.FRAME_HELP if mode == "image_to_video" else 'Give it "role": "reference", or no role.'
    return _HINTS.get(code)


def _explain(issues: list[dict[str, Any]]) -> str:
    """Every message, then each hint once."""
    hints = dict.fromkeys(i["hint"] for i in issues if i.get("hint"))
    return " ".join(["; ".join(str(i.get("message")) for i in issues), *hints])


def _issues(body: dict[str, Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    issues = body.get("issues") or []
    return ([i for i in issues if i.get("severity") == "error"], [i for i in issues if i.get("severity") != "error"])


def _validate(request: dict[str, Any]) -> dict[str, Any]:
    status, body = get_client().post("/api/generation/validate", json_body=request)
    if status >= 400 or not isinstance(body, dict) or "issues" not in body:
        raise ToolFailure("backend", f"Validation could not run (HTTP {status}).",
                          **({"issues": body.get("issues")} if isinstance(body, dict) and body.get("issues") else {}))
    errors, warnings = _issues(body)
    errors = [{**e, "hint": hint} if (hint := _hint(e.get("code"), request["mode"])) else e for e in errors]
    return {"valid": not errors, "errors": errors, "warnings": warnings}


def _estimate(request: dict[str, Any]) -> dict[str, Any]:
    # The source makes the backend measure reference videos, as for the MCP budget.
    status, body = get_client().post("/api/generation/estimate", json_body={**request, "source": SOURCE})
    body = checked(status, body, "Estimating the cost")
    return {"estimate": body.get("estimate"), "unavailable": body.get("unavailable")}


def _with_problems(request: dict[str, Any], result: dict[str, Any]) -> dict[str, Any]:
    """An estimate reply without an estimate, with what is wrong with the request."""
    try:
        problems = _validate(request)["errors"]
    except Exception:  # noqa: BLE001 - only an explanation: the reply stands without it
        return result
    if not problems:
        return result
    unavailable = {"code": "invalid_request", **(result["unavailable"] or {}),
                   "message": f"There is no estimate, and generate would refuse this request: {_explain(problems)}"}
    return {**result, "unavailable": unavailable, "problems": problems}


def estimate_usd(estimate: dict[str, Any] | None) -> float | None:
    if not estimate:
        return None
    usd = estimate.get("usd_equivalent")
    if usd is None and str(estimate.get("unit", "")).lower() == "usd":
        usd = estimate.get("amount")
    return float(usd) if isinstance(usd, (int, float)) and not isinstance(usd, bool) else None


def _check_cap(name: str, value: float | None) -> None:
    # `not >=` also refuses NaN, which no estimate is ever above.
    if value is not None and (isinstance(value, bool) or not isinstance(value, (int, float)) or not value >= 0):
        raise ToolFailure("invalid_max_cost", f"'{name}' must be a number of US dollars, 0 or more.")


def _character_id(character: str | None, cache: dict[str, Any] | None = None) -> str | None:
    """The id of the character to link the run to, if one was named."""
    if character is None or not str(character).strip():
        return None
    return lookup.find_character(get_client(), character, cache)["id"]


def _require_valid(request: dict[str, Any]) -> list[dict[str, Any]]:
    """The warnings of a valid request; refuses an invalid one."""
    validation = _validate(request)
    if not validation["valid"]:
        raise ToolFailure("validation", _explain(validation["errors"]),
                          issues=validation["errors"] + validation["warnings"])
    return validation["warnings"]


def _unknown_cost(cost: dict[str, Any], advice: str) -> ToolFailure:
    reason = (cost.get("unavailable") or {}).get("message") or "The estimate has no US dollar value."
    return ToolFailure("unknown_cost", f"Not submitted: there is no cost estimate for this request. {reason} "
                                       f"{advice}", estimate=cost["estimate"], unavailable=cost.get("unavailable"))


def _checked_cost(request: dict[str, Any], max_cost_usd: float | None,
                  allow_unknown_cost: bool) -> tuple[dict[str, Any], float | None]:
    """(estimate reply, its US dollars) of a request that may be submitted."""
    cost = _estimate(request)
    usd = estimate_usd(cost["estimate"])
    if usd is None and not allow_unknown_cost:
        raise _unknown_cost(cost, "Pass allow_unknown_cost=true to run it anyway.")
    if max_cost_usd is not None and usd is not None and usd > max_cost_usd:
        raise ToolFailure("over_budget", f"Not submitted: the estimate is ${usd:.4f}, above max_cost_usd "
                                         f"${float(max_cost_usd):.4f}.", estimate=cost["estimate"], usd=usd)
    return cost, usd


def _submit_body(request: dict[str, Any], label: str | None, character_id: str | None) -> dict[str, Any]:
    body: dict[str, Any] = {**request, "source": SOURCE, "client_request_id": f"mcp-{uuid.uuid4()}"}
    if label is not None and str(label).strip():
        body["label"] = str(label).strip()
    if character_id:
        body["character_id"] = character_id
    return body


@tool(read_only=True)
def validate_generation(provider: str, model: str, mode: str, prompt: str = "", duration: int | None = None,
                        resolution: str | None = None, aspect_ratio: str | None = None,
                        settings: dict[str, Any] | None = None,
                        references: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Check a request against the model's limits without running it or
    spending anything. Returns `valid`, `errors` and `warnings` (each with
    code, field and message, and some errors a `hint` on how to fix them). Same parameters as `generate`, including
    character references."""
    request = build_request(provider, model, mode, prompt, duration, resolution, aspect_ratio, settings, references)
    return {"ok": True, **_validate(request), "references": request["references"]}


@tool(read_only=True)
def estimate_cost(provider: str, model: str, mode: str, prompt: str = "", duration: int | None = None,
                  resolution: str | None = None, aspect_ratio: str | None = None,
                  settings: dict[str, Any] | None = None,
                  references: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Estimate what a generation would cost, from BlockFlow's price list. Never
    contacts the provider and never spends anything. Returns `estimate`
    (`amount`, `unit` such as credits or usd, `usd_equivalent`, `basis`,
    `confidence`, `source`) or `estimate: null` with `unavailable.message`
    explaining why there is none; `problems` then lists what `generate` would
    refuse, if anything. When the cost depends on a reference video's
    length, the app measures local files; a `url` video has no estimate. Same
    parameters as `generate`, including character references."""
    request = build_request(provider, model, mode, prompt, duration, resolution, aspect_ratio, settings, references)
    result = _estimate(request)
    if result["estimate"] is None:
        result = _with_problems(request, result)
    return {"ok": True, **result, "usd": estimate_usd(result["estimate"])}


@tool(read_only=False, spends=True)
def generate(provider: str, model: str, mode: str, prompt: str = "", duration: int | None = None,
             resolution: str | None = None, aspect_ratio: str | None = None, settings: dict[str, Any] | None = None,
             references: list[dict[str, Any]] | None = None, wait: bool = False, timeout_s: float = 600,
             max_cost_usd: float | None = None, allow_unknown_cost: bool = False,
             label: str | None = None, character: str | None = None) -> dict[str, Any]:
    """Run an image or video generation. THIS SPENDS THE USER'S PROVIDER
    CREDITS (Kie or PiAPI, billed by the provider). Check the cost with
    `estimate_cost` first and pass `max_cost_usd` to cap it.

    Steps: validate -> estimate -> submit. Refused, with nothing sent, when
    validation fails, when there is no cost estimate (unless
    `allow_unknown_cost` is true), or when the estimate in USD is above
    `max_cost_usd`. Also refused when it does not fit the user's MCP budget
    (see `mcp_budget` in every result): `budget_exceeded` (`error.budget` has
    `requested_usd` and, per limit in `exceeded`, what is left and when it
    resets), `budget_unknown_cost` (a limit is set and there is no estimate;
    `allow_unknown_cost` does not override it) or `budget_unavailable`.
    There is no estimate when the cost depends on a reference video whose
    length the app could not measure, such as a `url` one: use a local file.

    - provider / model / mode: from `list_models` / `get_model`.
    - prompt, duration (seconds), resolution, aspect_ratio, settings
      ({key: value}): as `get_model` lists them; omitted values use the defaults.
    - references: [{kind: image|video|audio, path | url | character,
      media?, role?}]. Give exactly one of:
      `path`, an absolute file on this computer (copied into the BlockFlow
      output folder) or an /outputs/... app path; `url`, a public http(s) URL;
      `character`, a saved character's name or id (see `list_characters`,
      `get_character`): {kind: "image", character: "Mia"} is its default face,
      {kind: "audio", character: "Mia"} its default audio, and
      {kind: "video"|"audio"|"image", character: "Mia", media: "<file label or
      media id>"} one specific file (video always needs `media`). Character
      files are used where they are; they go through the same validation and
      cost checks. `role`: reference (default), first_frame or last_frame.
      image_to_video needs "role": "first_frame" on the starting image, allows
      "role": "last_frame" on an ending image if the model does, and takes no
      other references (omni_reference_to_video does). Audio (speech, music, ambience) is sent to the model as
      audio; say in the prompt what to do with it, mentioning it as `get_model`
      shows (e.g. `@sound_1` for Kling 4.0 on Kie). The old kind "voice" is read
      as audio and a `name` is ignored.
    - wait: true to wait (up to `timeout_s`, default 600) and return outputs,
      status, actual cost and error; false returns the job id at once (then use
      `job_status` / `wait_for_jobs`).
    - character: a saved character's name or id. Links the run to them in any
      mode, so the result shows with what was made with them. It only links: it
      does not change the prompt, references or cost. To use their face, also
      add {kind: "image", character: ...} to references. An unknown or
      ambiguous name is refused before anything is submitted.
    - label: the run's name in the Artifacts page (default "MCP — <model> — <time>").

    Every result has `stage` (validate, estimate, submit or wait): how far it
    got. Once the job exists, every result, error or not, has its `job_id`.
    An error with a `job_id` means the job was created and may be spending
    credits: do NOT call generate again; follow `next` (job_status /
    wait_for_jobs with that job_id). A `submit` error that says the job may
    have been created (a timeout or lost connection) has no job_id: check
    list_jobs (source "mcp") or the Artifacts page before trying again.
    Errors without `next` were refused before anything was sent.

    The finished job is saved as a run in Artifacts (MCP filter)."""
    stage = GenerateStage.VALIDATE
    job_id: str | None = None
    try:
        _check_cap("max_cost_usd", max_cost_usd)
        timeout = tools_jobs._timeout(timeout_s)
        character_id = _character_id(character)
        request = build_request(provider, model, mode, prompt, duration, resolution, aspect_ratio, settings,
                                references)
        warnings = _require_valid(request)
        stage = GenerateStage.ESTIMATE
        cost, usd = _checked_cost(request, max_cost_usd, allow_unknown_cost)

        stage = GenerateStage.SUBMIT
        body = _submit_body(request, label, character_id)
        # Sent once and never retried: a second submit could be a second paid job.
        status, reply = get_client().post("/api/generation/submit", json_body=body)
        job = checked(status, reply, "Submitting the generation")["job"]
        job_id = job["job_id"]
        if not isinstance(job_id, str) or not job_id:
            raise ValueError("the backend's reply names no job id")
        result: dict[str, Any] = {"ok": True, "job_id": job_id, "stage": stage, "estimate": cost["estimate"],
                                  "estimate_usd": usd, "warnings": warnings}
        if character_id:
            result["character_id"] = character_id
        if not wait:
            return {**result, "status": job.get("status"), "job": tools_jobs.summarize(job),
                    "next": "Use job_status or wait_for_jobs with this job_id."}
        stage = GenerateStage.WAIT
        jobs, pending = tools_jobs.wait_for([job_id], timeout)
        final = tools_jobs.summarize(jobs[job_id], roots=reference_input.output_folders(get_client()))
        result.update({"stage": stage, "status": final["status"], "job": final, "timed_out": bool(pending)})
        if pending:
            result["next"] = ("Still running; waiting stopped but the job continues. Use wait_for_jobs to keep "
                              "waiting, or cancel_job to stop following it.")
        return result
    except Exception as exc:  # noqa: BLE001 - every failure answers with its stage (and job id)
        failed = failure_result(exc)
        failed["stage"] = stage
        if job_id is not None:
            failed.update(job_id=job_id, next=_after_job_hint(job_id))
        elif stage == GenerateStage.SUBMIT and _maybe_submitted(exc):
            failed["error"]["message"] = (
                f"{failed['error']['message'].rstrip()} The submit request may have reached BlockFlow, so the job "
                "may have been created and may be spending credits: check list_jobs (source \"mcp\") or the "
                "Artifacts page before trying again.")
            failed["next"] = _MAYBE_SUBMITTED_HINT
        return failed


def _batch_hint(batch_id: str) -> str:
    return (f'Do not call generate_batch again yet: the jobs may have been created and may be spending credits. '
            f'Check list_jobs(batch_id="{batch_id}") first. All the jobs of a batch are created, or none.')


@contextmanager
def _naming_item(index: int) -> Iterator[None]:
    """A refusal raised inside names ``items[index]``."""
    try:
        yield
    except ToolFailure as failure:
        name, found = f"items[{index}]", failure.result["error"]
        details = {k: v for k, v in found.items() if k not in ("kind", "message")}
        if isinstance(details.get("field"), str):
            details["field"] = f"{name}.{details['field']}"
        raise ToolFailure(found["kind"], f"{name}: {found['message']}", item=index, **details) from None


def _check_items(items: Any) -> None:
    """The shape of every item, before any file is copied or the backend is asked."""
    if not isinstance(items, list) or not 1 <= len(items) <= MAX_BATCH_ITEMS:
        raise ToolFailure("invalid_items", f"'items' must be a list of 1 to {MAX_BATCH_ITEMS} objects.")
    for i, item in enumerate(items):
        with _naming_item(i):
            if not isinstance(item, dict):
                raise ToolFailure("invalid_items", f"must be an object with {', '.join(ITEM_FIELDS)}.")
            unknown = [str(k) for k in item if k not in ITEM_FIELDS]
            if unknown:
                raise ToolFailure("invalid_items", f"unknown: {', '.join(unknown)}. An item takes only "
                                                   f"{', '.join(ITEM_FIELDS)}; everything else is shared by the "
                                                   "batch.", unknown=unknown)
            for name in ("prompt", "character", "label"):
                if item.get(name) is not None and not isinstance(item[name], str):
                    raise ToolFailure("invalid_items", f"'{name}' must be text.")


@tool(read_only=False, spends=True)
def generate_batch(provider: str, model: str, mode: str, items: list[dict[str, Any]], duration: int | None = None,
                   resolution: str | None = None, aspect_ratio: str | None = None,
                   settings: dict[str, Any] | None = None, max_cost_usd: float | None = None,
                   max_total_cost_usd: float | None = None, allow_unknown_cost: bool = False) -> dict[str, Any]:
    """Run 1 to 20 image or video generations with one model and settings. THIS
    SPENDS THE USER'S PROVIDER CREDITS for every item (Kie or PiAPI, billed by
    the provider). Check the cost of each with `estimate_cost` first, and pass
    `max_cost_usd` and `max_total_cost_usd` to cap it.

    - Shared by every item, as in `generate`: provider, model, mode, duration,
      resolution, aspect_ratio, settings.
    - items: [{prompt, references, character, label}], each as in `generate`
      and all optional. Any other key is refused.
    - max_cost_usd: the cap for EACH item. max_total_cost_usd: the cap for the
      whole batch; refused when any item has no estimate.
    - allow_unknown_cost: as in `generate`, for every item.

    Every item is validated and estimated before anything is submitted, and the
    batch's total must fit the user's MCP budget (`mcp_budget`; the same
    `budget_...` errors as `generate`). When anything is refused, nothing is
    queued and nothing is sent; an error about one item names it (`items[2]`,
    and `error.item`: 2). All the jobs are created, or none. After that they
    are independent: one failing does not stop the others.

    Returns `batch_id` and `job_ids` (in item order) at once, without waiting,
    with `items` ({index, job_id, status, estimate, estimate_usd, warnings})
    and `estimate_total_usd` (null when an estimate is missing). Follow the
    jobs with `wait_for_jobs`, or find them again with `list_jobs(batch_id=...)`.

    Every result has `stage` (validate, estimate or submit). An error with a
    `batch_id` means the jobs may have been created and may be spending
    credits: do NOT call generate_batch again; check
    `list_jobs(batch_id=...)` first. Errors without `next` were refused before
    anything was sent. Each finished job is saved as its own run in Artifacts."""
    stage = GenerateStage.VALIDATE
    batch_id = f"batch-{uuid.uuid4()}"
    try:
        _check_cap("max_cost_usd", max_cost_usd)
        _check_cap("max_total_cost_usd", max_total_cost_usd)
        _check_shared(provider, model, mode, settings)
        _check_items(items)
        requests, warnings, character_ids = [], [], []
        characters: dict[str, Any] = {}  # read from the backend once
        for i, item in enumerate(items):
            with _naming_item(i):
                character_ids.append(_character_id(item.get("character"), characters))
                requests.append(build_request(provider, model, mode, item.get("prompt"), duration, resolution,
                                              aspect_ratio, settings, item.get("references")))
                warnings.append(_require_valid(requests[i]))

        stage = GenerateStage.ESTIMATE
        costs = []
        for i, request in enumerate(requests):
            with _naming_item(i):
                cost, usd = _checked_cost(request, max_cost_usd, allow_unknown_cost)
                if usd is None and max_total_cost_usd is not None:
                    raise _unknown_cost(cost, "max_total_cost_usd needs an estimate for every item.")
                costs.append((cost["estimate"], usd))
        known = [usd for _, usd in costs if usd is not None]
        # Rounded, so that 0.1 + 0.2 is not above a cap of 0.3.
        total = round(math.fsum(known), 9) if len(known) == len(costs) else None
        if max_total_cost_usd is not None and total is not None and total > max_total_cost_usd:
            raise ToolFailure("over_budget", f"Not submitted: the batch's estimate is ${total:.4f}, above "
                                             f"max_total_cost_usd ${float(max_total_cost_usd):.4f}.", usd=total)

        stage = GenerateStage.SUBMIT
        body = {"batch_id": batch_id, "items": [
            _submit_body(request, item.get("label"), character_id)
            for request, item, character_id in zip(requests, items, character_ids, strict=True)]}
        # Sent once and never retried: a second submit could be a second paid batch.
        status, reply = get_client().post("/api/generation/submit-batch", json_body=body)
        jobs = checked(status, reply, "Submitting the batch")["jobs"]
        job_ids = [job["job_id"] for job in jobs]
        if len(job_ids) != len(items) or not all(isinstance(j, str) and j for j in job_ids):
            raise ValueError("the backend's reply does not name a job for every item")
        results = []
        for i, (estimate, usd) in enumerate(costs):
            entry = {"index": i, "job_id": job_ids[i], "status": jobs[i].get("status"), "estimate": estimate,
                     "estimate_usd": usd, "warnings": warnings[i]}
            if character_ids[i]:
                entry["character_id"] = character_ids[i]
            results.append(entry)
        return {"ok": True, "batch_id": batch_id, "job_ids": job_ids, "stage": stage, "items": results,
                "estimate_total_usd": total,
                "next": "Use wait_for_jobs with these job_ids, or list_jobs with this batch_id."}
    except Exception as exc:  # noqa: BLE001 - every failure answers with its stage (and batch id)
        failed = failure_result(exc)
        failed["stage"] = stage
        # A conflict over an id made just now means this very request arrived before.
        if stage == GenerateStage.SUBMIT and (_maybe_submitted(exc) or failed["error"].get("job_ids")):
            failed["error"]["message"] = (
                f"{failed['error']['message'].rstrip()} The batch may have reached BlockFlow, so its jobs may have "
                f'been created and may be spending credits: check list_jobs(batch_id="{batch_id}") before trying '
                "again.")
            failed.update(batch_id=batch_id, next=_batch_hint(batch_id))
        return failed


TOOLS = [validate_generation, estimate_cost, generate, generate_batch]
