"""Errors the MCP tools return: what was wrong, how to fix it, and mcp_budget.

Errors only explain. These tests also check that nothing refused before is
accepted now. The real validation, estimate and catalog routes run; submits
are faked, so nothing is queued, sent or charged."""

from __future__ import annotations

import asyncio
import json
from urllib.parse import urlsplit

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.byok import references
from backend.byok import routes as byok_routes
from blockflow_mcp import client as mcp_client
from blockflow_mcp import server
from blockflow_mcp.client import BackendClient, unreachable_message
from blockflow_mcp.references import FRAME_HELP
from blockflow_mcp.tools_catalog import get_model
from blockflow_mcp.tools_characters import create_character
from blockflow_mcp.tools_generation import estimate_cost, generate, generate_batch, validate_generation
from blockflow_mcp.tools_jobs import job_status
from blockflow_mcp.tools_runs import get_run
from tests.budget_fakes import budget_env
from tests.mcp_fakes import BASE

IMAGE = {"kind": "image", "path": "/outputs/start.png"}
I2V = {"provider": "kie", "model": "wan-3.0-prime", "mode": "image_to_video", "duration": 5, "resolution": "480P"}
T2I = {"provider": "kie", "model": "seedream-5-pro", "mode": "text_to_image"}


@pytest.fixture
def submits(tmp_path, monkeypatch):
    with budget_env(tmp_path, monkeypatch):
        (references.output_root() / "start.png").write_bytes(b"image")
        app = FastAPI()
        app.include_router(byok_routes.router)
        http = TestClient(app)
        sent = []

        def transport(method, url, headers, body, timeout):
            path = urlsplit(url).path
            if path == "/api/mcp/budget":
                return 200, b'{"ok": true, "mcp_budget": "not_set"}'
            if path.startswith("/api/generation/submit"):
                sent.append(json.loads(body))
                return 200, b'{"ok": true, "job": {"job_id": "j", "status": "QUEUED"}, "jobs": []}'
            if path.startswith(("/api/jobs", "/api/runs")):
                return 404, b'{"ok": false, "error": "Not found"}'
            reply = http.request(method, path, content=body, headers=headers)
            return reply.status_code, reply.content

        mcp_client.set_client(BackendClient(BASE, transport=transport))
        yield sent
        mcp_client.set_client(None)


# ------------------------------------------------------------------ frames


@pytest.mark.parametrize("refs", [[IMAGE], [{**IMAGE, "role": "first_frame"}, IMAGE], [], [{**IMAGE, "type": "first_frame"}]])
def test_frame_errors_say_how_to_mark_the_first_frame_and_still_refuse(submits, refs):
    checked = validate_generation(**I2V, prompt="slow push in", references=refs)
    assert checked["valid"] is False and all('"role": "first_frame"' in e["hint"] for e in checked["errors"])
    one = generate(**I2V, prompt="slow push in", references=refs)
    batch = generate_batch(**I2V, items=[{"prompt": "slow push in", "references": refs}])
    for result in (one, batch):
        message = result["error"]["message"]
        assert result["error"]["kind"] == "validation"
        assert message.count(FRAME_HELP) == 1  # once, however many frame issues there are
    assert submits == []


def test_a_marked_first_frame_is_sent_unchanged(submits):
    assert generate(**I2V, prompt="slow push in", references=[{**IMAGE, "role": "first_frame"}])["ok"] is True
    assert submits[0]["references"] == [{"kind": "image", "role": "first_frame", "local": "/outputs/start.png"}]


def test_a_frame_role_in_another_mode_is_told_to_be_a_reference(submits):
    result = generate("kie", "seedream-5.5", "image_to_image", prompt="make it blue",
                      references=[{**IMAGE, "role": "first_frame"}])
    assert '"role": "reference"' in result["error"]["message"] and '"role": "first_frame"' not in result["error"]["message"]


def test_get_model_explains_frames_only_for_image_to_video(submits):
    assert '"role": "first_frame"' in get_model("wan-3.0-prime", "kie", "image_to_video")["reference_input"]
    other = get_model("seedream-5.5", "kie", "image_to_image")["reference_input"]
    assert "first_frame" not in other and "character" in other and "name?" not in other
    assert '"role": "first_frame"' in generate.__doc__ and '"role": "first_frame"' in server.INSTRUCTIONS


# ------------------------------------------------------------------ the next step


@pytest.mark.parametrize("change,step", [
    ({"model": "nope"}, "list_models"), ({"provider": "fal"}, "list_models"), ({"mode": "img"}, "list_models"),
    ({"mode": "image_to_video"}, "list_models"), ({"settings": {"nope": 1}}, "get_model"),
])
def test_validation_errors_name_the_tool_that_lists_the_choices(submits, change, step):
    request = {**T2I, "prompt": "a red fox", **change}
    assert step in generate(**request)["error"]["message"]
    assert any(step in e.get("hint", "") for e in validate_generation(**request)["errors"])
    assert submits == []


def test_a_missing_output_file_says_to_check_the_path(submits):
    result = generate(**I2V, references=[{"kind": "image", "path": "/outputs/gone.png", "role": "first_frame"}])
    assert "Check the path" in result["error"]["message"] and submits == []


@pytest.mark.parametrize("request_", [
    {**I2V, "references": [IMAGE]}, {**I2V, "duration": 99, "references": [{**IMAGE, "role": "first_frame"}]},
    {**T2I, "model": "nope"}, {**T2I, "settings": {"nope": 1}},
])
def test_estimate_cost_says_why_an_invalid_request_has_no_estimate(submits, request_):
    result = estimate_cost(**request_, prompt="slow push in")
    errors = validate_generation(**request_, prompt="slow push in")["errors"]
    assert result["ok"] is True and result["estimate"] is None and result["usd"] is None
    assert result["problems"] == errors != []
    assert result["unavailable"]["code"] == "not_priceable_request"
    assert all(e["message"] in result["unavailable"]["message"] for e in errors)


def test_estimate_cost_adds_nothing_to_an_estimate_or_when_the_check_fails(submits, monkeypatch):
    assert "problems" not in estimate_cost(**T2I)  # no prompt: it can still be priced
    real = mcp_client.get_client().transport

    def no_validation(method, url, *rest):
        return (500, b"{}") if url.endswith("/validate") else real(method, url, *rest)

    monkeypatch.setattr(mcp_client.get_client(), "transport", no_validation)
    result = estimate_cost(**{**T2I, "model": "nope"}, prompt="a red fox")
    assert result["ok"] is True and "problems" not in result and "cannot be priced" in result["unavailable"]["message"]


def test_get_model_says_what_is_available(submits):
    not_offered = get_model("wan-3.0-prime", "piapi", "image_to_video")["error"]
    assert not_offered["kind"] == "unknown_provider" and not_offered["available"] == ["kie"]
    assert "not offered by 'piapi'" in not_offered["message"] and "kie" in not_offered["message"]
    assert "kie" in get_model("wan-3.0-prime", "fal", "image_to_video")["error"]["message"]
    wrong_mode = get_model("wan-3.0-prime", "kie", "text_to_image")["error"]
    assert wrong_mode["kind"] == "unsupported_mode" and "image_to_video" in wrong_mode["message"]


def test_other_errors_say_what_to_do(submits, tmp_path):
    note = tmp_path / "note.txt"
    note.write_text("x")
    wrong = validate_generation(**I2V, references=[{"kind": "image", "path": str(note)}])["error"]["message"]
    assert "not an image file" in wrong
    gone = validate_generation(**I2V, references=[{"kind": "image", "path": "/tmp/no-such.png"}])["error"]["message"]
    assert "does not exist on the computer running BlockFlow Studio" in gone
    role = validate_generation(**I2V, references=[{**IMAGE, "role": "start"}])["error"]["message"]
    assert "only in image_to_video" in role
    assert "web URLs are not accepted" in create_character("Mia", "https://x.test/a.png")["error"]["message"]
    assert "list_jobs" in job_status("nope")["error"]["message"]
    assert "list_runs" in get_run("nope")["error"]["message"]


def test_an_unreachable_app_never_invites_a_second_submit():
    text = unreachable_message(BASE, ConnectionRefusedError())
    assert "restarting" in text and "uv run app.py" in text and "try again" not in text.lower()


# ------------------------------------------------------------------ wrong arguments (FastMCP)


def call(name, arguments):
    fastmcp = pytest.importorskip("fastmcp", reason="run with `uv run --with fastmcp python -m pytest tests/test_mcp_*.py`")

    async def run():
        async with fastmcp.Client(server.build_server()) as client:
            return await client.call_tool(name, arguments, raise_on_error=False)

    reply = asyncio.run(run())
    result = json.loads(reply.content[0].text)
    assert reply.structured_content == result
    return result


@pytest.mark.parametrize("tool", [fn.__name__ for fn in server.tool_functions()])
def test_every_tool_explains_an_unknown_argument(submits, tool):
    result = call(tool, {"commit_message": "SECRET-VALUE"})
    error = result["error"]
    assert result["ok"] is False and result["mcp_budget"] == "not_set"
    assert error["kind"] == "invalid_arguments" and error["message"].startswith(f"{tool} was not run")
    assert "'commit_message' is not an argument" in error["message"]
    assert {"argument": "commit_message", "problem": "unknown"}.items() <= error["issues"][-1].items() or any(
        i["argument"] == "commit_message" and i["problem"] == "unknown" for i in error["issues"])
    text = json.dumps(result)
    assert "SECRET-VALUE" not in text and "pydantic" not in text.lower()
    assert submits == []


@pytest.mark.parametrize("tool,arguments,argument,problem", [
    ("generate", {"provider": "kie"}, "model", "missing"),
    ("generate", {**T2I, "duration": "five"}, "duration", "invalid"),
    ("generate", {**T2I, "references": "start.png"}, "references", "invalid"),
    ("generate", {**T2I, "references": ["start.png"]}, "references[0]", "invalid"),
    ("create_character", {"name": "Mia", "face": "/outputs/start.png", "files": ["x"]}, "files[0]", "invalid"),
    ("list_jobs", {"limit": "many"}, "limit", "invalid"),
])
def test_argument_errors_name_the_argument(submits, tool, arguments, argument, problem):
    error = call(tool, arguments)["error"]
    assert error["kind"] == "invalid_arguments" and f"'{argument}'" in error["message"]
    assert (argument, problem) in [(i["argument"], i["problem"]) for i in error["issues"]]
    assert submits == []


def test_argument_errors_list_what_the_tool_takes(submits):
    error = call("create_character", {"name": "Mia", "face": "/outputs/start.png", "commit_message": "x"})["error"]
    assert error["arguments"] == ["name", "face", "description", "files"] and error["required"] == ["name", "face"]
    assert "It takes: name, face, description, files." in error["message"]


def test_a_shared_prompt_in_a_batch_is_told_to_go_in_the_items(submits):
    error = call("generate_batch", {**T2I, "prompt": "a red fox", "items": [{}]})["error"]
    assert "Put 'prompt' in each of the items" in error["message"] and submits == []


def test_valid_calls_and_the_tools_own_errors_pass_through(submits):
    assert call("get_model", {"model": "wan-3.0-prime", "provider": "kie", "mode": "image_to_video"})["ok"] is True
    assert call("job_status", {"job_id": "nope"})["error"]["kind"] == "not_found"
    assert call("validate_generation", {**T2I, "prompt": "a red fox", "duration": None})["ok"] is True
