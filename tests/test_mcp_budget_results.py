"""``mcp_budget`` in every MCP tool result (blockflow_mcp/client.py), and the
backend's budget refusal as ``generate`` reports it. Fake backend, no network."""

from __future__ import annotations

import functools
import json

import pytest

from blockflow_mcp import client as mcp_client
from blockflow_mcp import server, tools_jobs
from blockflow_mcp.tools_generation import generate
from blockflow_mcp.tools_jobs import job_status
from tests.mcp_fakes import BUDGET_PATH, FakeBackend, job

T2I = {"provider": "kie", "model": "seedream-5-pro", "mode": "text_to_image", "prompt": "a lighthouse"}
DAY = {"limit_usd": 5.0, "spent_usd": 1.25, "remaining_usd": 3.75, "resets_at": "2026-12-02T00:00:00+02:00"}


@pytest.fixture
def backend(monkeypatch):
    fake = FakeBackend()
    fake.on("POST", "/api/generation/validate", {"ok": True, "issues": []})
    fake.on("POST", "/api/generation/estimate",
            {"ok": True, "estimate": {"amount": 7, "unit": "credits", "usd_equivalent": 0.035}})
    fake.on("POST", "/api/generation/submit", {"ok": True, "job": job("j1")})
    fake.on_job("j1", job("j1", "COMPLETED"))
    mcp_client.set_client(fake.client())
    monkeypatch.setattr(tools_jobs, "sleep", lambda s: None)
    yield fake
    mcp_client.set_client(None)


def budget(backend, value, status=200):
    backend.on("GET", BUDGET_PATH, {"ok": True, "mcp_budget": value} if status == 200 else value, status=status)


def test_every_registered_tool_reports_the_budget_even_when_it_fails(backend):
    budget(backend, {"day": DAY})
    for fn in server.tool_functions():
        before = len(backend.budget_reads)
        # Wrong arguments: every tool fails before it does anything.
        result = fn(no_such_argument=1)
        assert result["ok"] is False and result["mcp_budget"] == {"day": DAY}, fn.__name__
        assert len(backend.budget_reads) == before + 1


def test_success_and_error_results_carry_it(backend):
    assert job_status("j1")["mcp_budget"] == "not_set"
    missing = job_status("nope")
    assert missing["error"]["kind"] == "not_found" and missing["mcp_budget"] == "not_set"
    budget(backend, {"hour": DAY, "month": DAY})
    assert job_status("j1")["mcp_budget"] == {"hour": DAY, "month": DAY}


def test_it_is_read_after_the_tool_has_run_with_a_short_timeout(backend):
    submitted = []

    def read(call):
        submitted.append("/api/generation/submit" in backend.paths())
        return 200, {"ok": True, "mcp_budget": "not_set"}

    backend.on("GET", BUDGET_PATH, read)
    assert generate(**T2I)["job_id"] == "j1"
    assert submitted == [True]
    assert backend.budget_reads[0]["timeout"] == mcp_client.BUDGET_TIMEOUT_S <= 5


@pytest.mark.parametrize("value", [
    None, "", "unavailable", "unlimited", 5, [], {}, {"year": DAY}, {"day": None}, {"day": {}},
    {"day": {**DAY, "remaining_usd": None}}, {"day": {**DAY, "spent_usd": "1"}}, {"day": {**DAY, "limit_usd": True}},
    {"day": {**DAY, "resets_at": 5}},
])
def test_a_bad_reply_is_unavailable_and_never_not_set(backend, value):
    budget(backend, value)
    assert job_status("j1")["mcp_budget"] == "unavailable"


@pytest.mark.parametrize("reply,status", [
    (ConnectionRefusedError("refused"), 200), (TimeoutError("slow"), 200), (RuntimeError("anything"), 200),
    ({"ok": False, "kind": "budget_unavailable", "error": "x", "mcp_budget": "not_set"}, 503),
    ({"ok": False, "mcp_budget": "not_set"}, 200), ({"mcp_budget": "not_set"}, 200),
    ({"detail": "Not Found"}, 404), (["not_set"], 200),
])
def test_a_failed_read_keeps_the_result_and_its_job_id(backend, reply, status):
    backend.on("GET", BUDGET_PATH, reply, status=status)
    result = generate(**T2I)
    assert result["ok"] is True and result["job_id"] == "j1" and result["stage"] == "submit"
    assert result["mcp_budget"] == "unavailable"
    backend.on("GET", "/api/jobs/j1", TimeoutError("slow"))
    lost = generate(**T2I, wait=True)
    assert lost["ok"] is False and lost["job_id"] == "j1" and lost["mcp_budget"] == "unavailable"


def test_the_helper_adds_it_to_a_launchers_own_error(backend):
    budget(backend, {"day": DAY})
    own = {"ok": False, "error": {"kind": "invalid_path", "message": "x"}}
    assert mcp_client.add_mcp_budget(own) == {**own, "mcp_budget": {"day": DAY}}
    assert "mcp_budget" not in own  # not changed in place
    stale = {**own, "mcp_budget": "not_set"}
    assert mcp_client.add_mcp_budget(stale)["mcp_budget"] == {"day": DAY}


def test_a_wrapped_tool_list_still_works(backend, monkeypatch):
    """A launcher replaces TOOLS entries with functools.wraps wrappers that are
    called with keyword arguments."""
    seen = []

    def wrap(fn):
        @functools.wraps(fn)
        def wrapper(**kwargs):
            seen.append(kwargs)
            return fn(**kwargs)
        return wrapper

    monkeypatch.setattr(tools_jobs, "TOOLS", [wrap(fn) for fn in tools_jobs.TOOLS])
    wrapped = {fn.__name__: fn for fn in server.tool_functions()}["job_status"]
    assert wrapped.mcp_annotations["readOnlyHint"] is True
    assert wrapped(job_id="j1")["mcp_budget"] == "not_set" and seen == [{"job_id": "j1"}]


@pytest.mark.parametrize("kind,status,details", [
    ("budget_exceeded", 402, {"requested_usd": 0.035, "exceeded": [{"period": "day", **DAY, "remaining_usd": 0.01}]}),
    ("budget_unknown_cost", 402, None),
    ("budget_unavailable", 409, None),
])
def test_generate_passes_a_budget_refusal_through_intact(backend, kind, status, details):
    backend.on("POST", "/api/generation/submit",
               {"ok": False, "kind": kind, "error": "Not submitted.", "issues": [],
                **({"budget": details} if details else {})}, status=status)
    result = generate(**T2I, allow_unknown_cost=True)
    assert result == {"ok": False, "stage": "submit", "mcp_budget": "not_set", "error": {
        "kind": kind, "message": "Not submitted.", "status": status, **({"budget": details} if details else {})}}
    assert backend.paths().count("/api/generation/submit") == 1


def test_no_tool_can_change_the_budget():
    from pathlib import Path

    package = Path(mcp_client.__file__).parent
    users = [p.name for p in package.glob("*.py") if BUDGET_PATH in p.read_text(encoding="utf-8")]
    assert users == ["client.py"]
    assert "mcp_budget" in server.INSTRUCTIONS
    assert "app-prefs" not in json.dumps([p.read_text(encoding="utf-8") for p in package.glob("*.py")])
