"""generate_batch: the all-or-nothing batch submit in the backend, and the MCP
tool on top of it. Temporary database, Kie faked at the HTTP transport (backend)
or a fake backend (tool); nothing here can spend credits."""

from __future__ import annotations

import json
import sqlite3
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend import job_routes, job_store, mcp_budget
from backend.byok import references, service
from backend.byok import routes as byok_routes
from blockflow_mcp import client as mcp_client
from blockflow_mcp import references as mcp_refs
from blockflow_mcp.client import BackendClient
from blockflow_mcp.tools_generation import MAX_BATCH_ITEMS, generate, generate_batch
from blockflow_mcp.tools_jobs import list_jobs
from tests.budget_fakes import (
    IMAGE_USD,
    WAIT,
    FakeFfprobe,
    all_jobs,
    budget_env,
    image_payload,
    set_limits,
)
from tests.mcp_fakes import FakeBackend, job

BATCH = "/api/generation/submit-batch"


@pytest.fixture
def kie(tmp_path, monkeypatch):
    with budget_env(tmp_path, monkeypatch) as transport:
        yield transport


@pytest.fixture
def api(kie):
    app = FastAPI()
    app.include_router(byok_routes.router)
    app.include_router(job_routes.router)
    return TestClient(app)


def batch(*items, batch_id="batch-1"):
    return {"batch_id": batch_id, "items": [
        {**image_payload(client_request_id=f"{batch_id}-{i}"), **item} for i, item in enumerate(items)]}


def wait_all():
    for j in all_jobs():
        service.wait_for_job(j["job_id"], WAIT)


# ------------------------------------------------------------------ job store


def test_create_jobs_saves_then_publishes_in_order(tmp_path):
    store = job_store.JobStore(tmp_path / "jobs.db")
    seen = []
    store.subscribe_callback(lambda e: seen.append((e["job"]["job_id"], len(list(store.iter_jobs())))))
    made = store.create_jobs([{"source": "mcp", "provider": "kie", "model": f"m{i}"} for i in range(3)])
    assert [j["model"] for j in made] == ["m0", "m1", "m2"]
    assert seen == [(j["job_id"], 3) for j in made]  # every row was saved before the first event
    assert store.create_jobs([]) == []


@pytest.mark.parametrize("bad", [
    {"source": "mcp", "provider": "", "model": "m"},  # refused before the transaction
    {"source": "mcp", "provider": "kie", "model": "m", "job_id": "same"},  # refused inside it
])
def test_create_jobs_is_all_or_nothing(tmp_path, bad):
    store = job_store.JobStore(tmp_path / "jobs.db")
    seen = []
    store.subscribe_callback(seen.append)
    with pytest.raises(ValueError):
        store.create_jobs([{"source": "mcp", "provider": "kie", "model": "m", "job_id": "same"}, bad])
    assert list(store.iter_jobs()) == [] and seen == []


def test_list_jobs_by_batch_searches_every_job(tmp_path):
    store = job_store.JobStore(tmp_path / "jobs.db")
    old = store.create_jobs([{"source": "mcp", "provider": "kie", "model": "m", "request": {"batch_id": "b"}}] * 2)
    store.create_jobs([{"source": "mcp", "provider": "kie", "model": "m", "request": {}}] * 30)
    found = store.list_jobs(batch_id="b", limit=20)
    assert {j["job_id"] for j in found} == {j["job_id"] for j in old}
    assert store.list_jobs(batch_id="B") == [] and len(store.list_jobs(limit=500)) == 32


# ------------------------------------------------------------------ backend batch submit


def test_a_batch_creates_independent_jobs_in_item_order(kie, api):
    body = batch({"params": {"prompt": "first prompt"}, "label": "First"},
                 {"params": {"prompt": "second prompt"}})
    reply = api.post(BATCH, json=body)
    assert reply.status_code == 200 and reply.json()["batch_id"] == "batch-1"
    jobs = reply.json()["jobs"]
    assert [j["request"]["params"]["prompt"] for j in jobs] == ["first prompt", "second prompt"]
    assert [j["request"]["client_request_id"] for j in jobs] == ["batch-1-0", "batch-1-1"]
    assert {j["source"] for j in jobs} == {"mcp"} and jobs[0]["request"]["label"] == "First"
    kie.gate.set()
    wait_all()
    assert len(kie.creates) == 2
    for stored in all_jobs():  # both survive the request rewrite before the submit
        assert stored["request"]["provider_request"]
        assert stored["request"]["batch_id"] == "batch-1" and stored["request"]["estimate_usd"] == IMAGE_USD
    listed = api.get("/api/jobs", params={"batch_id": "batch-1"}).json()["jobs"]
    assert {j["job_id"] for j in listed} == {j["job_id"] for j in jobs}
    assert api.get("/api/jobs", params={"batch_id": "other"}).json()["jobs"] == []


def test_every_bad_item_is_named_and_nothing_is_created(kie, api):
    reply = api.post(BATCH, json=batch({}, {"params": {}}, {}, {"model": "nope"}))
    assert reply.status_code == 422 and reply.json()["kind"] == "validation"
    assert "items[1]: " in reply.json()["error"] and "items[3]: " in reply.json()["error"]
    fields = [i["field"] for i in reply.json()["issues"]]
    assert fields and all(f.startswith(("items[1]", "items[3]")) for f in fields)
    assert all_jobs() == [] and kie.creates == []


@pytest.mark.parametrize("body", [
    None, [], {}, {"batch_id": "b"}, {"batch_id": "b", "items": []}, {"batch_id": "b", "items": {}},
    {"batch_id": "", "items": [image_payload(client_request_id="a")]},
    {"batch_id": 5, "items": [image_payload(client_request_id="a")]},
    {"batch_id": "x" * 201, "items": [image_payload(client_request_id="a")]},
    {"batch_id": "b", "items": [None]},
    {"batch_id": "b", "items": [image_payload()]},  # no client_request_id
    {"batch_id": "b", "items": [image_payload(client_request_id="a")] * 2},  # the same one twice
    {"batch_id": "b", "items": [image_payload(client_request_id="a", source="pipeline")]},
    {"batch_id": "b", "items": [image_payload(client_request_id=str(i)) for i in range(21)]},
])
def test_a_malformed_batch_is_refused(kie, api, body):
    reply = api.post(BATCH, json=body)
    assert reply.status_code == 422 and reply.json()["kind"] == "validation" and reply.json()["issues"]
    assert all_jobs() == []


def test_a_missing_key_refuses_the_whole_batch(kie, api):
    reply = api.post(BATCH, json=batch({}, {"provider": "piapi"}))
    assert reply.status_code == 400 and reply.json()["kind"] == "auth" and "items[1]" in reply.json()["error"]
    assert all_jobs() == []


def test_the_batch_total_is_checked_against_the_budget(kie, api):
    set_limits(day=0.1)  # two images fit, three do not
    reply = api.post(BATCH, json=batch({}, {}, {}))
    assert reply.status_code == 402 and reply.json()["kind"] == "budget_exceeded"
    assert reply.json()["budget"]["requested_usd"] == pytest.approx(3 * IMAGE_USD)
    assert reply.json()["budget"]["exceeded"][0]["remaining_usd"] == 0.1
    assert all_jobs() == [] and kie.creates == []
    assert api.post(BATCH, json=batch({}, {})).status_code == 200
    assert mcp_budget.status()["day"]["spent_usd"] == pytest.approx(2 * IMAGE_USD)


def test_with_a_limit_an_item_without_an_estimate_blocks_the_batch(kie, api):
    set_limits(day=100)
    auto = {"model": "seedance-2", "mode": "text_to_video", "params": {"prompt": "a red fox", "duration": -1}}
    reply = api.post(BATCH, json=batch({}, auto))
    assert reply.status_code == 402 and reply.json()["kind"] == "budget_unknown_cost"
    assert "items[1]" in reply.json()["error"] and all_jobs() == []


def test_a_batch_measures_a_shared_video_once_and_names_an_unmeasured_one(kie, api, monkeypatch):
    ffprobe = FakeFfprobe()
    monkeypatch.setattr(subprocess, "run", ffprobe)
    for name in ("shared.mp4", "broken.mp4"):
        (references.output_root() / name).write_bytes(b"video")
    ffprobe.outcomes["broken.mp4"] = "N/A"

    def omni(name):
        return {"model": "seedance-2.5", "mode": "omni_reference_to_video",
                "references": [{"kind": "video", "local": f"/outputs/{name}"}]}

    set_limits(day=100)
    auto = {"model": "seedance-2", "mode": "text_to_video", "params": {"prompt": "a red fox", "duration": -1}}
    reply = api.post(BATCH, json=batch(omni("shared.mp4"), omni("broken.mp4"), omni("broken.mp4"), auto))
    assert reply.status_code == 402 and reply.json()["kind"] == "budget_unknown_cost"
    error = reply.json()["error"]
    assert "length of a reference video in items[1], items[2]" in error
    assert "no cost estimate in US dollars for items[3]" in error and "items[0]" not in error
    assert ffprobe.files() == ["shared.mp4", "broken.mp4"]  # a failure is not retried either
    assert all_jobs() == [] and kie.creates == []

    ffprobe.calls.clear()
    jobs = api.post(BATCH, json=batch(*[omni("shared.mp4")] * 20)).json()["jobs"]
    assert ffprobe.files() == ["shared.mp4"]
    assert [j["request"]["estimate_usd"] for j in jobs] == [2.85] * 20
    assert mcp_budget.status()["day"]["spent_usd"] == 57
    ffprobe.calls.clear()
    assert api.post(BATCH, json=batch(omni("shared.mp4"), {"model": "nope"}, batch_id="b2")).status_code == 422
    assert ffprobe.calls == []  # nothing is measured for a batch that is refused anyway


def test_a_failed_save_leaves_no_rows_events_or_dispatch(kie, monkeypatch):
    store, events, real, calls = job_store.get_store(), [], job_store.JobStore._write, []
    store.subscribe_callback(events.append)

    def fails_on_the_third(conn, job, *, insert):
        calls.append(job["job_id"])
        if len(calls) == 3:
            raise sqlite3.OperationalError("disk full")
        real(conn, job, insert=insert)

    monkeypatch.setattr(job_store.JobStore, "_write", staticmethod(fails_on_the_third))
    dispatched = []
    monkeypatch.setattr(service, "_dispatch", lambda *a: dispatched.append(a))
    with pytest.raises(sqlite3.OperationalError):
        service.submit_batch(batch({}, {}, {}))
    assert len(calls) == 3 and all_jobs() == [] and events == [] and dispatched == []
    assert service._phases == {}
    monkeypatch.setattr(job_store.JobStore, "_write", staticmethod(real))
    set_limits(day=1)
    assert mcp_budget.status()["day"]["spent_usd"] == 0  # nothing stays reserved
    assert len(service.submit_batch(batch({}, {}, {}))) == 3  # and the batch_id is still free


def test_one_job_that_cannot_start_does_not_stop_the_others(kie, monkeypatch):
    real, seen = service._dispatch, []

    def broken_second(job_id, fn):
        seen.append(job_id)
        if len(seen) == 2:
            raise RuntimeError("can't start new thread")
        return real(job_id, fn)

    monkeypatch.setattr(service, "_dispatch", broken_second)
    jobs = service.submit_batch(batch({}, {}, {}))
    assert [j["job_id"] for j in jobs] == seen and len(seen) == 3
    assert jobs[1]["status"] == "FAILED"
    kie.gate.set()
    wait_all()
    assert len(kie.creates) == 2
    set_limits(day=1)
    assert mcp_budget.status()["day"]["spent_usd"] == pytest.approx(2 * IMAGE_USD)


def test_a_batch_id_never_creates_a_second_set_of_jobs(kie, api, monkeypatch):
    first = api.post(BATCH, json=batch({}, {})).json()["jobs"]
    ids = [j["job_id"] for j in first]
    kie.gate.set()
    wait_all()  # finished jobs count as well as active ones
    monkeypatch.setattr(job_store, "_default_store", None)  # and it survives a restart
    for body in (batch({}, {}), {**batch({}, batch_id="other"), "batch_id": " batch-1 "}):
        reply = api.post(BATCH, json=body)
        assert reply.status_code == 409 and reply.json()["kind"] == "conflict"
        assert reply.json()["batch_id"] == "batch-1" and reply.json()["job_ids"] == ids
    assert len(all_jobs()) == 2 and len(kie.creates) == 2


def test_an_item_cannot_reuse_the_request_id_of_an_active_job(kie, api):
    service.submit_generation(image_payload(client_request_id="batch-1-1"))
    reply = api.post(BATCH, json=batch({}, {}))
    assert reply.status_code == 409 and "items[1]" in reply.json()["error"]
    assert len(all_jobs()) == 1


def test_simultaneous_batches_cannot_overspend_or_repeat(kie):
    set_limits(day=4 * IMAGE_USD)
    barrier = threading.Barrier(8)

    def submit(n):
        barrier.wait(WAIT)
        try:
            return len(service.submit_batch(batch({}, {}, batch_id=f"batch-{n // 2}")))  # each id is sent twice
        except service.GenerationError as err:
            return err.kind

    with ThreadPoolExecutor(8) as pool:
        results = list(pool.map(submit, range(8)))
    assert results.count(2) == 2 and len(all_jobs()) == 4
    per_batch = [j["request"]["batch_id"] for j in all_jobs()]
    assert sorted(per_batch.count(b) for b in set(per_batch)) == [2, 2]


# ------------------------------------------------------------------ generate_batch

SHARED = {"provider": "kie", "model": "seedream-5-pro", "mode": "text_to_image"}


def replies(call):
    items = call["json"]["items"]
    return 200, {"ok": True, "batch_id": call["json"]["batch_id"],
                 "jobs": [job(f"j{i}", request=item) for i, item in enumerate(items)]}


@pytest.fixture
def backend():
    fake = FakeBackend()
    fake.on("POST", "/api/generation/validate", {"ok": True, "issues": []})
    fake.on("POST", "/api/generation/estimate",
            {"ok": True, "estimate": {"amount": 20, "unit": "credits", "usd_equivalent": 0.1}})
    fake.on("POST", BATCH, replies)
    mcp_client.set_client(fake.client())
    mcp_refs._imported.clear()
    yield fake
    mcp_client.set_client(None)


def prompts(n):
    return [{"prompt": f"prompt number {i}"} for i in range(n)]


def estimates(backend, *usd):
    backend.on("POST", "/api/generation/estimate", [
        {"ok": True, "estimate": None if u is None else {"amount": u, "unit": "usd", "usd_equivalent": u}}
        for u in usd])


def test_generate_batch_submits_every_item_once_and_returns_at_once(backend):
    items = [{"prompt": "a", "label": " One "},
             {"prompt": "b", "references": [{"kind": "image", "url": "https://x.test/a.png"}]}]
    result = generate_batch(**SHARED, items=items, duration=5.0, resolution="1k", aspect_ratio="1:1",
                            settings={"quality": "high"})
    assert backend.paths("POST") == ["/api/generation/validate"] * 2 + ["/api/generation/estimate"] * 2 + [BATCH]
    [body] = backend.bodies(BATCH)
    params = {"duration": 5, "resolution": "1k", "aspect_ratio": "1:1", "settings": {"quality": "high"}}
    ids = [item.pop("client_request_id") for item in body["items"]]
    assert len(set(ids)) == 2 and all(i.startswith("mcp-") for i in ids)
    assert body["items"] == [
        {**SHARED, "params": {**params, "prompt": "a"}, "references": [], "source": "mcp", "label": "One"},
        {**SHARED, "params": {**params, "prompt": "b"}, "source": "mcp",
         "references": [{"kind": "image", "role": "reference", "url": "https://x.test/a.png"}]}]
    assert result["ok"] is True and result["stage"] == "submit" and result["mcp_budget"] == "not_set"
    assert result["batch_id"] == body["batch_id"] and result["batch_id"].startswith("batch-")
    assert result["job_ids"] == ["j0", "j1"] and result["estimate_total_usd"] == 0.2
    assert [(i["index"], i["job_id"], i["estimate_usd"]) for i in result["items"]] == [(0, "j0", 0.1), (1, "j1", 0.1)]
    assert "wait_for_jobs" in result["next"]
    assert generate_batch(**SHARED, items=prompts(1))["batch_id"] != result["batch_id"]


def test_a_batch_of_one_to_twenty_items(backend):
    assert MAX_BATCH_ITEMS == service.MAX_BATCH_ITEMS == 20
    assert len(generate_batch(**SHARED, items=prompts(20))["job_ids"]) == 20
    sent = len(backend.calls)
    for bad in ([], prompts(21), None, {}, "x"):
        result = generate_batch(**SHARED, items=bad)
        assert result["error"]["kind"] == "invalid_items" and result["stage"] == "validate"
    assert len(backend.calls) == sent


@pytest.mark.parametrize("item", [
    "x", {"prompt": "a", "seed": 1}, {"prompt": "a", "model": "other"}, {"prompt": 5}, {"prompt": "a", "label": 5},
    {"prompt": "a", "character": ["Mia"]},
])
def test_a_bad_item_is_named_before_any_backend_call(backend, item):
    result = generate_batch(**SHARED, items=[{"prompt": "a"}, {"prompt": "b"}, item])
    assert result["error"]["kind"] == "invalid_items" and result["error"]["item"] == 2
    assert "items[2]" in result["error"]["message"] and backend.calls == []


def test_unknown_item_keys_are_listed(backend):
    error = generate_batch(**SHARED, items=[{"prompt": "a", "seed": 1}])["error"]
    assert "seed" in error["message"] and error["unknown"] == ["seed"]


def test_an_item_that_fails_validation_references_or_character_is_named(backend):
    issue = {"code": "x", "severity": "error", "field": "params.prompt", "message": "Too long."}
    backend.on("POST", "/api/generation/validate", [{"ok": True, "issues": []}, {"ok": False, "issues": [issue]}])
    result = generate_batch(**SHARED, items=prompts(3))
    assert result["error"] == {"kind": "validation", "message": "items[1]: Too long.", "item": 1, "issues": [issue]}
    assert result["stage"] == "validate" and "next" not in result
    backend.on("POST", "/api/generation/validate", {"ok": True, "issues": []})
    bad_ref = generate_batch(**SHARED, items=[{"prompt": "a"}, {"references": [{"kind": "image", "url": "ftp://x"}]}])
    assert bad_ref["error"]["kind"] == "invalid_url" and bad_ref["error"]["item"] == 1
    assert bad_ref["error"]["message"].startswith("items[1]: ")
    assert bad_ref["error"]["field"] == "items[1].references[0]"
    backend.on("GET", "/api/characters", {"characters": []})
    unknown = generate_batch(**SHARED, items=[{"prompt": "a", "character": "Nobody"}])
    assert unknown["error"]["item"] == 0 and unknown["error"]["message"].startswith("items[0]: ")
    assert backend.bodies(BATCH) == []


def test_shared_mistakes_are_not_blamed_on_an_item(backend):
    for args, kind in (({"provider": ""}, "missing_field"), ({"settings": {"api_key": "s3cret"}}, "key_in_request"),
                       ({"max_cost_usd": -1}, "invalid_max_cost"), ({"max_cost_usd": float("nan")}, "invalid_max_cost"),
                       ({"max_total_cost_usd": True}, "invalid_max_cost")):
        result = generate_batch(**{**SHARED, "items": prompts(2), **args})
        assert result["error"]["kind"] == kind and "item" not in result["error"]
        assert "s3cret" not in json.dumps(result)
    assert backend.calls == []


def test_max_cost_is_per_item_and_the_total_is_for_the_batch(backend):
    estimates(backend, 0.1, 0.3, 0.1)
    over = generate_batch(**SHARED, items=prompts(3), max_cost_usd=0.2)
    assert over["error"]["kind"] == "over_budget" and over["error"]["item"] == 1 and over["stage"] == "estimate"
    estimates(backend, 0.1, 0.1, 0.1)
    total = generate_batch(**SHARED, items=prompts(3), max_cost_usd=0.2, max_total_cost_usd=0.25)
    assert total["error"]["kind"] == "over_budget" and total["error"]["usd"] == 0.3
    assert "max_total_cost_usd" in total["error"]["message"] and "item" not in total["error"]
    assert backend.bodies(BATCH) == []
    assert generate_batch(**SHARED, items=prompts(3), max_total_cost_usd=0.3)["ok"] is True


def test_unknown_costs_need_permission_and_never_fit_a_total(backend):
    estimates(backend, 0.1, None)
    refused = generate_batch(**SHARED, items=prompts(2))
    assert refused["error"]["kind"] == "unknown_cost" and refused["error"]["item"] == 1
    estimates(backend, 0.1, None)
    capped = generate_batch(**SHARED, items=prompts(2), allow_unknown_cost=True, max_total_cost_usd=100)
    assert capped["error"]["kind"] == "unknown_cost" and capped["error"]["item"] == 1
    assert "max_total_cost_usd" in capped["error"]["message"] and backend.bodies(BATCH) == []
    estimates(backend, 0.1, None)
    allowed = generate_batch(**SHARED, items=prompts(2), allow_unknown_cost=True)
    assert allowed["ok"] is True and allowed["estimate_total_usd"] is None


def test_a_character_links_its_own_item_only(backend):
    cid = "char_" + "a" * 32
    backend.on("GET", "/api/characters", {"characters": [{"id": cid, "name": "Mia", "media": []}]})
    result = generate_batch(**SHARED, items=[{"prompt": "a"}, {"prompt": "b", "character": "mia"}])
    assert [i.get("character_id") for i in backend.bodies(BATCH)[0]["items"]] == [None, cid]
    assert [i.get("character_id") for i in result["items"]] == [None, cid]


@pytest.mark.parametrize("reply,status", [
    (TimeoutError("slow"), 200), (ConnectionResetError("reset"), 200), ({"ok": False, "error": "x"}, 500),
    ({"ok": True}, 200), ({"ok": True, "jobs": [job("j0")]}, 200), ({"ok": True, "jobs": [{}, {}]}, 200),
    ({"ok": False, "kind": "conflict", "error": "Used.", "batch_id": "b", "job_ids": ["j0"]}, 409),
])
def test_a_batch_that_may_have_arrived_gives_its_id_and_is_not_retried(backend, reply, status):
    backend.on("POST", BATCH, reply, status=status)
    result = generate_batch(**SHARED, items=prompts(2))
    [sent] = backend.bodies(BATCH)
    assert result["ok"] is False and result["stage"] == "submit" and result["batch_id"] == sent["batch_id"]
    check = f'list_jobs(batch_id="{sent["batch_id"]}")'
    assert check in result["error"]["message"] and check in result["next"]
    assert "not call generate_batch again" in result["next"].lower()


@pytest.mark.parametrize("reply,status,kind", [
    (ConnectionRefusedError("refused"), 200, "backend_unreachable"),
    ({"ok": False, "kind": "budget_exceeded", "error": "No.", "issues": [],
      "budget": {"requested_usd": 0.2, "exceeded": []}}, 402, "budget_exceeded"),
    ({"ok": False, "kind": "budget_unavailable", "error": "No.", "issues": []}, 409, "budget_unavailable"),
])
def test_a_batch_that_was_certainly_refused_says_so(backend, reply, status, kind):
    backend.on("POST", BATCH, reply, status=status)
    result = generate_batch(**SHARED, items=prompts(2))
    assert result["error"]["kind"] == kind and "next" not in result and "batch_id" not in result
    assert result["error"].get("budget") == (reply.get("budget") if isinstance(reply, dict) else None)


def test_list_jobs_filters_by_batch_and_summaries_carry_it(backend):
    in_batch = job("a", request={"batch_id": "batch-9", "params": {}})
    backend.on("GET", "/api/jobs", {"ok": True, "jobs": [in_batch, job("b")]})
    result = list_jobs(batch_id=" batch-9 ")
    assert backend.calls[-1]["query"] == {"batch_id": "batch-9", "limit": "20"}
    assert result["jobs"][0]["batch_id"] == "batch-9" and "batch_id" not in result["jobs"][1]
    assert list_jobs(batch_id=5)["error"]["kind"] == "invalid_batch_id"


def test_generate_batch_warns_like_generate():
    assert generate_batch.mcp_annotations == generate.mcp_annotations
    assert "THIS SPENDS THE USER'S PROVIDER" in " ".join(generate_batch.__doc__.split())


def test_the_tool_and_the_real_backend_agree(kie, api):
    """generate_batch against the real routes: same body, same refusals."""

    def transport(method, url, headers, body, timeout):
        reply = api.request(method, url.removeprefix("http://backend.test"), content=body, headers=headers)
        return reply.status_code, reply.content

    mcp_client.set_client(BackendClient("http://backend.test", transport=transport))
    try:
        result = generate_batch(**SHARED, items=prompts(3), max_total_cost_usd=0.105)
        assert result["ok"] is True and result["job_ids"] == [j["job_id"] for j in reversed(all_jobs())]
        assert result["estimate_total_usd"] == 0.105
        listed = list_jobs(batch_id=result["batch_id"])
        assert listed["count"] == 3 and {j["batch_id"] for j in listed["jobs"]} == {result["batch_id"]}
        set_limits(day=0.12)
        for refused in (generate_batch(**SHARED, items=prompts(1)), generate(**SHARED, prompt="a red fox")):
            assert refused["error"]["kind"] == "budget_exceeded" and refused["error"]["status"] == 402
            assert refused["error"]["budget"]["requested_usd"] == IMAGE_USD
            assert refused["error"]["budget"]["exceeded"][0]["remaining_usd"] == 0.015
        assert len(all_jobs()) == 3
    finally:
        mcp_client.set_client(None)
