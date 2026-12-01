"""Tool group: labelled ComfyUI workflows on the user's own RunPod pod
(/api/remote-comfyui/*).

Listing and checking only read. ``run_comfyui_workflow`` uses the pod, which
bills by time and not by run: there is no estimate, and neither a cost cap nor
the MCP budget covers it. So every run needs the user's yes, which
``user_approved`` states. The backend checks every value again and sends a
job to ComfyUI at most once. The jobs are followed and cancelled like any
other (``tools_jobs``). The pod's key and the workflow's digest are sent with a
run, so that it is the workflow read here that runs, and never shown.
"""

import uuid
from collections.abc import Mapping
from typing import Any

from blockflow_mcp import references as reference_input
from blockflow_mcp import tools_jobs
from blockflow_mcp.client import ToolFailure, backend_failure, checked, failure_result, get_client, tool
from blockflow_mcp.tools_generation import SOURCE, GenerateStage, _character_id, _maybe_submitted

PATH = "/api/remote-comfyui"
POD_TIMEOUT_S = 180.0  # the backend reads the pod before it answers
POD_COST = ("RunPod bills the pod for as long as it is on, also between runs. There is no cost estimate, and neither "
            "max_cost_usd nor the MCP budget covers pod time. BlockFlow cannot stop the pod: the user stops it on "
            "RunPod.")
_HIDDEN = ("pod", "digest")


def _public(value: Mapping[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in value.items() if k not in _HIDDEN}


def _read_workflows() -> dict[str, Any]:
    status, body = get_client().get(f"{PATH}/workflows", timeout=POD_TIMEOUT_S)
    return checked(status, body, "Reading the pod's workflows")


def _find(listing: Mapping[str, Any], workflow_id: str) -> dict[str, Any]:
    wanted = workflow_id.strip() if isinstance(workflow_id, str) else workflow_id
    for workflow in listing["workflows"]:
        if workflow["id"] == wanted:
            return workflow
    more = " Some of the pod's workflows could not be read." if listing.get("incomplete") else ""
    raise ToolFailure("unknown_workflow", f"The pod has no workflow with id {workflow_id!r}.{more} Use "
                                          "list_comfyui_workflows to see the ids.",
                      available=[w["id"] for w in listing["workflows"]])


def _inputs(workflow: Mapping[str, Any], prompt: str, references: Any) -> dict[str, Any]:
    """The run's inputs. A workflow has at most one input of each kind, so a
    file's kind says which one it is for. Refuses what cannot fit before any
    file is copied."""
    by_kind = {spec["kind"]: spec for spec in workflow["inputs"]}
    inputs: dict[str, Any] = {}
    if prompt:
        if "text" not in by_kind:
            raise ToolFailure("input_not_accepted", "This workflow takes no prompt.", field="prompt")
        inputs[by_kind["text"]["name"]] = prompt
    counts: dict[str, int] = {}
    for i, ref in enumerate(references if isinstance(references, list) else []):
        if not isinstance(ref, Mapping):
            continue  # refused by normalize_references
        field = f"references[{i}]"
        if ref.get("url") is not None:
            raise ToolFailure("local_file_required", f"{field}: a ComfyUI workflow takes files, not URLs. Use 'path' "
                                                     "or 'character'.", field=field)
        if ref.get("role") not in (None, "", "reference"):
            raise ToolFailure("role_not_supported", f"{field}: ComfyUI workflows have no roles. Leave 'role' out.",
                              field=field)
        kind = reference_input.KIND_ALIASES.get(str(ref.get("kind")), ref.get("kind"))
        if kind not in reference_input.KINDS:
            continue  # refused by normalize_references
        spec = by_kind.get(kind)
        if spec is None:
            raise ToolFailure("input_not_accepted", f"{field}: this workflow takes no {kind} file.", field=field)
        counts[kind] = counts.get(kind, 0) + 1
        if counts[kind] > spec["max"]:
            raise ToolFailure("too_many", f"{field}: this workflow takes at most {spec['max']} {kind} "
                                          f"file{'' if spec['max'] == 1 else 's'}.", field=field)
    for ref in reference_input.normalize_references(get_client(), references):
        spec = by_kind[ref["kind"]]
        if spec["max"] > 1:
            inputs.setdefault(spec["name"], []).append(ref["local"])
        else:
            inputs[spec["name"]] = ref["local"]
    return inputs


def _settings(workflow: Mapping[str, Any], settings: Any) -> dict[str, Any]:
    """Every setting: the caller's value, else its default (a seed: random)."""
    if settings is not None and not isinstance(settings, dict):
        raise ToolFailure("invalid_settings", "'settings' must be an object of {name: value}.")
    return {**{c["name"]: c.get("default") for c in workflow["controls"]}, **(settings or {})}


@tool(read_only=True)
def list_comfyui_workflows() -> dict[str, Any]:
    """The ComfyUI workflows on the user's own RunPod pod, connected in the
    app's Remote ComfyUI block. Only reads. Each workflow has its `id`, `title`,
    `inputs` (name, kind, min and max count, and `mention`: how the prompt names
    a file, such as "<Picture {n}>", where {n} counts the files of that kind),
    `min_files` (files needed in all), `controls` (the settings, with their
    options or limits, and defaults), `output_kind` and `loras` (how many, and the limits of
    `strength`; null when it takes none). `incomplete`: some workflows could
    not be read. `skipped`: files that are not usable workflows, and why."""
    listing = _read_workflows()
    return {"ok": True, "workflows": [_public(w) for w in listing["workflows"]],
            "incomplete": bool(listing.get("incomplete")), "skipped": listing.get("skipped") or []}


@tool(read_only=True)
def check_comfyui_workflow(workflow_id: str) -> dict[str, Any]:
    """Check that the pod can run one workflow. Only reads and runs nothing.
    `ready` is true when it can. `readiness` has the `status`, a `message`, what
    is `missing` (nodes, models, options) and `loras`, the exact LoRA names a
    run may use (`loras_truncated`: there are more). Also returns the
    `workflow`, as list_comfyui_workflows does."""
    workflow = _find(_read_workflows(), workflow_id)
    status, body = get_client().get(f"{PATH}/workflows/{workflow['id']}/readiness", timeout=POD_TIMEOUT_S)
    readiness = checked(status, body, "Checking the workflow")["readiness"]
    return {"ok": True, "ready": readiness.get("status") == "ready", "workflow": _public(workflow),
            "readiness": _public(readiness)}


def _submit(body: dict[str, Any]) -> dict[str, Any]:
    # Sent once and never retried: a second submit could be a second run.
    status, reply = get_client().post(f"{PATH}/runs", json_body=body, timeout=POD_TIMEOUT_S)
    try:
        job = checked(status, reply, "Starting the workflow")["job"]
    except ToolFailure:
        failure = backend_failure(status, reply, "Starting the workflow")
        if isinstance(reply, Mapping) and isinstance(reply.get("readiness"), Mapping):
            failure.result["error"]["readiness"] = _public(reply["readiness"])
        raise failure from None
    if not isinstance(job.get("job_id"), str) or not job["job_id"]:
        raise ValueError("the backend's reply names no job id")
    return job


@tool(read_only=False, spends=True)
def run_comfyui_workflow(workflow_id: str, prompt: str = "", references: list[dict[str, Any]] | None = None,
                         settings: dict[str, Any] | None = None, loras: list[dict[str, Any]] | None = None,
                         user_approved: bool = False, wait: bool = False, timeout_s: float = 600,
                         label: str | None = None, character: str | None = None) -> dict[str, Any]:
    """Run one ComfyUI workflow on the user's own RunPod pod. THIS USES THE
    USER'S POD, WHICH RUNPOD BILLS BY TIME. There is no cost estimate, and no
    cost cap or MCP budget covers it. Ask the user before EVERY run, and pass
    `user_approved` true only after they said yes to that run: a yes to an
    earlier run does not count. Without it nothing is sent.

    Use `check_comfyui_workflow` first. The app repeats its checks and refuses
    a run that is not ready or has a value outside the limits.

    - workflow_id: from `list_comfyui_workflows`.
    - prompt: the text. Name the files as the inputs' `mention` shows.
    - references: [{kind: image|video|audio, path | character, media?}], as in
      `generate`, but with no `url` and no `role`. Each file goes to the
      workflow's input of its kind, in the order given.
    - settings: {name: value} from the workflow's `controls`. The others use
      their defaults, and a seed left out is random.
    - loras: [{name, strength}], in the order they are applied, with exact
      names from `check_comfyui_workflow`.
    - wait: true waits up to `timeout_s` (default 600) for the result; false
      returns the job id at once (then use `job_status` / `wait_for_jobs`).
    - label, character: the run's name in Artifacts, and the saved character
      it is linked to. As in `generate`, `character` only links.

    Every result has `stage` (validate, submit or wait) and `pod_cost`. Once
    the job exists, every result has its `job_id`: do NOT run it again, follow
    that job. A `submit` error that says the job may have been created has no
    job_id: check list_jobs (source "mcp") first. cancel_job also asks the pod
    to stop the job, but the pod stays on. A finished run is saved in
    Artifacts."""
    stage = GenerateStage.VALIDATE
    job_id: str | None = None
    try:
        if user_approved is not True:
            raise ToolFailure("approval_required", "Not sent: ask the user whether to run this workflow on their pod, "
                                                   "then pass user_approved=true if they say yes to this run.")
        timeout = tools_jobs._timeout(timeout_s)
        listing = _read_workflows()
        workflow = _find(listing, workflow_id)
        body: dict[str, Any] = {
            "workflow_id": workflow["id"], "pod": listing["pod"], "digest": workflow["digest"],
            "settings": _settings(workflow, settings), "loras": loras or [], "source": SOURCE,
            "client_request_id": f"mcp-{uuid.uuid4()}",
        }
        if label is not None and str(label).strip():
            body["label"] = str(label).strip()
        character_id = _character_id(character)
        if character_id:
            body["character_id"] = character_id
        body["inputs"] = _inputs(workflow, prompt, references)

        stage = GenerateStage.SUBMIT
        job = _submit(body)
        job_id = job["job_id"]
        result: dict[str, Any] = {"ok": True, "job_id": job_id, "stage": stage, "pod_cost": POD_COST}
        if not wait:
            return {**result, "status": job.get("status"), "job": tools_jobs.summarize(job),
                    "next": "Use job_status or wait_for_jobs with this job_id."}
        stage = GenerateStage.WAIT
        jobs, pending = tools_jobs.wait_for([job_id], timeout)
        final = tools_jobs.summarize(jobs[job_id], roots=reference_input.output_folders(get_client()))
        result.update({"stage": stage, "status": final["status"], "job": final, "timed_out": bool(pending)})
        if pending:
            result["next"] = "Still running. Use wait_for_jobs to keep waiting, or cancel_job to stop the job."
        return result
    except Exception as exc:  # noqa: BLE001 - every failure answers with its stage (and job id)
        failed = {**failure_result(exc), "stage": stage, "pod_cost": POD_COST}
        if job_id is not None:
            failed.update(job_id=job_id, next=f"Do not run the workflow again: job {job_id} exists. Follow it with "
                                              "job_status or wait_for_jobs.")
        elif stage == GenerateStage.SUBMIT and _maybe_submitted(exc):
            failed["next"] = ("Do not run the workflow again yet: the job may have been created. Check list_jobs with "
                              "source \"mcp\" first.")
            failed["error"]["message"] = f"{failed['error']['message'].rstrip()} {failed['next']}"
        return failed


TOOLS = [list_comfyui_workflows, check_comfyui_workflow, run_comfyui_workflow]
