"""The ComfyUI MCP tools (blockflow_mcp/tools_comfyui.py), against a fake
backend. No network and no pod."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from blockflow_mcp import client as mcp_client  # noqa: E402
from blockflow_mcp import tools_comfyui, tools_jobs  # noqa: E402
from blockflow_mcp.tools_comfyui import (  # noqa: E402
    check_comfyui_workflow,
    list_comfyui_workflows,
    run_comfyui_workflow,
)
from tests.mcp_fakes import FakeBackend, job  # noqa: E402

WORKFLOWS = "/api/remote-comfyui/workflows"
RUNS = "/api/remote-comfyui/runs"
CONTROLS = [
    {"name": "aspect_ratio", "type": "select", "label": "Aspect ratio", "options": ["1:1", "9:16"], "default": "9:16"},
    {"name": "duration", "type": "integer", "label": "Duration", "min": 1, "max": 15, "default": 5, "unit": "s"},
    {"name": "seed", "type": "seed", "label": "Seed", "min": 0, "max": 99},
]
PROMPT = {"name": "text", "kind": "text", "min": 1, "max": 1, "mention": None}


def workflow(workflow_id, *inputs):
    return {"id": workflow_id, "version": 1, "title": workflow_id.upper(), "inputs": [PROMPT, *inputs],
            "controls": CONTROLS, "min_files": 0, "output_kind": "video", "digest": f"digest-{workflow_id}",
            "loras": {"max": 2, "min": -2, "max_strength": 2, "step": 0.05, "default": 1}}


def files(name, kind, most):
    return {"name": name, "kind": kind, "min": 0, "max": most, "mention": None}


def comfy_job(status="QUEUED", **extra):
    return job("c1", status, provider="remote_comfyui", model="i2v", mode="workflow",
               request={"workflow_id": "i2v", "workflow_title": "I2V", "prompt": "a fox", "label": "Fox"}, **extra)


@pytest.fixture
def backend(monkeypatch):
    fake = FakeBackend()
    fake.on("GET", WORKFLOWS, {"ok": True, "pod": "pod-1", "incomplete": False, "skipped": [], "workflows": [
        workflow("t2v"), workflow("i2v", files("start", "image", 1)),
        workflow("r2v", files("pics", "image", 9), files("clips", "video", 3), files("sounds", "audio", 3))]})
    fake.on("GET", f"{WORKFLOWS}/i2v/readiness", {"ok": True, "readiness": {
        "workflow_id": "i2v", "status": "ready", "missing": [], "message": None, "pod": "pod-1",
        "digest": "digest-i2v", "loras": ["a.safetensors"], "loras_truncated": False}})
    fake.on("POST", RUNS, {"ok": True, "job": comfy_job()})
    fake.on_job("c1", comfy_job("COMPLETED"))
    mcp_client.set_client(fake.client())
    monkeypatch.setattr(tools_jobs, "sleep", lambda s: None)
    yield fake
    mcp_client.set_client(None)


def run(workflow_id="i2v", **kw):
    return run_comfyui_workflow(workflow_id, **{"prompt": "a fox", "user_approved": True, **kw})


def image(path="/outputs/a.png"):
    return {"kind": "image", "path": path}


def test_workflows_are_listed_without_the_pods_key_or_digest(backend):
    result = list_comfyui_workflows()
    assert [w["id"] for w in result["workflows"]] == ["t2v", "i2v", "r2v"]
    assert result["workflows"][1]["controls"] == CONTROLS
    assert "pod-1" not in str(result) and "digest" not in str(result)


def test_a_check_gives_the_limits_the_readiness_and_the_loras(backend):
    result = check_comfyui_workflow("i2v")
    assert result["ready"] is True and result["workflow"]["id"] == "i2v"
    assert result["readiness"]["loras"] == ["a.safetensors"]
    assert "pod-1" not in str(result) and "digest" not in str(result)
    assert check_comfyui_workflow("nope")["error"]["kind"] == "unknown_workflow"
    assert RUNS not in backend.paths()


def test_no_pod_is_reported_as_the_backend_says_it(backend):
    backend.on("GET", WORKFLOWS, {"ok": False, "error": "Connect a RunPod pod first.", "kind": "not_configured"}, 409)
    for result in (list_comfyui_workflows(), check_comfyui_workflow("i2v"), run()):
        assert result["error"]["kind"] == "not_configured"
    assert RUNS not in backend.paths()


@pytest.mark.parametrize("approved", [False, None, "true", 1])
def test_nothing_is_asked_or_sent_without_the_users_yes(backend, approved):
    result = run(user_approved=approved)
    assert result["error"]["kind"] == "approval_required" and "job_id" not in result
    assert backend.calls == []
    assert run_comfyui_workflow("i2v", "a fox")["error"]["kind"] == "approval_required"


def test_a_run_sends_defaults_the_checked_pod_and_the_mcp_source(backend):
    result = run(references=[image()], settings={"duration": 8},
                 loras=[{"name": "a.safetensors", "strength": 0.5}], label=" Fox ")
    [body] = backend.bodies(RUNS)
    assert body.pop("client_request_id").startswith("mcp-")
    assert body == {"workflow_id": "i2v", "pod": "pod-1", "digest": "digest-i2v", "source": "mcp", "label": "Fox",
                    "inputs": {"text": "a fox", "start": "/outputs/a.png"},
                    "settings": {"aspect_ratio": "9:16", "duration": 8, "seed": None},
                    "loras": [{"name": "a.safetensors", "strength": 0.5}]}
    assert (result["ok"], result["job_id"], result["stage"]) == (True, "c1", "submit")
    assert result["job"]["prompt"] == "a fox"


def test_files_go_to_the_input_of_their_kind_in_order(backend):
    run("r2v", references=[image("/outputs/1.png"), {"kind": "audio", "path": "/outputs/s.mp3"},
                           image("/outputs/2.png")])
    assert backend.bodies(RUNS)[0]["inputs"] == {
        "text": "a fox", "pics": ["/outputs/1.png", "/outputs/2.png"], "sounds": ["/outputs/s.mp3"]}


@pytest.mark.parametrize("workflow_id,refs,kind", [
    ("i2v", [{"kind": "image", "url": "https://x.test/a.png"}], "local_file_required"),
    ("i2v", [{"kind": "video", "path": "/outputs/a.mp4"}], "input_not_accepted"),
    ("i2v", [image(), image("/outputs/b.png")], "too_many"),
    ("i2v", [{**image(), "role": "last_frame"}], "role_not_supported"),
    ("t2v", [image()], "input_not_accepted"),
])
def test_references_the_workflow_cannot_take_are_refused(backend, workflow_id, refs, kind):
    result = run(workflow_id, references=refs)
    assert result["error"]["kind"] == kind and result["stage"] == "validate"
    assert backend.paths("POST") == []


def test_an_unknown_setting_is_left_to_the_backend_and_its_issues_come_back(backend):
    issues = [{"field": "settings.fps", "message": "This workflow has no such setting."}]
    backend.on("POST", RUNS, {"ok": False, "error": "No.", "kind": "validation", "issues": issues}, 422)
    result = run(references=[image()], settings={"fps": 5})
    assert backend.bodies(RUNS)[0]["settings"]["fps"] == 5
    assert result["error"]["issues"] == issues and "next" not in result


def test_a_pod_that_is_not_ready_says_what_is_missing(backend):
    readiness = {"status": "missing", "missing": [{"kind": "model", "name": "x", "where": "vae"}],
                 "pod": "pod-1", "digest": "d"}
    backend.on("POST", RUNS, {"ok": False, "error": "Missing.", "kind": "not_ready", "readiness": readiness}, 409)
    result = run()
    assert result["error"]["readiness"]["missing"] == readiness["missing"]
    assert "pod-1" not in str(result)


def test_waiting_returns_the_finished_job(backend):
    result = run(wait=True)
    assert (result["status"], result["stage"], result["timed_out"]) == ("COMPLETED", "wait", False)
    assert len(backend.bodies(RUNS)) == 1


def test_a_lost_reply_is_never_sent_again(backend):
    backend.on("POST", RUNS, TimeoutError())
    result = run()
    assert len(backend.bodies(RUNS)) == 1
    assert "list_jobs" in result["next"] and "job_id" not in result


def test_a_failure_after_the_job_exists_keeps_its_id(backend):
    backend.on("GET", "/api/jobs/c1", {"ok": False, "error": "broken"}, 500)
    result = run(wait=True)
    assert result["ok"] is False and result["job_id"] == "c1" and "Do not" in result["next"]


def test_every_run_says_the_budget_does_not_cover_the_pod(backend):
    for result in (run(), run(user_approved=False), run("nope")):
        assert result["pod_cost"] == tools_comfyui.POD_COST
    assert "budget" in tools_comfyui.POD_COST and "RunPod" in tools_comfyui.POD_COST


def test_cancelling_says_the_pod_keeps_billing(backend):
    backend.on("POST", "/api/jobs/c1/cancel", {"ok": True, "job": comfy_job("CANCELLED", remote_job_id="p1")})
    note = tools_jobs.cancel_job("c1")["note"]
    assert "pod" in note and "RunPod" in note and "provider may" not in note
