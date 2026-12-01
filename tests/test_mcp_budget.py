"""The MCP budget in the backend: the stored limits, the calendar windows, what
each job counts, and the check that blocks a submit. Temporary database, Kie
faked at the HTTP transport; nothing here can spend credits."""

from __future__ import annotations

import json
import math
import sqlite3
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend import db, job_store, mcp_budget, settings_store
from backend.byok import ledger, pricing, references, service
from backend.byok import routes as byok_routes
from backend.byok.errors import ProviderError
from backend.settings_routes import router as settings_router
from backend.statuses import JobStatus
from tests.budget_fakes import (
    IMAGE_USD,
    UPLOADED_URL,
    WAIT,
    FakeFfprobe,
    all_jobs,
    budget_env,
    image_payload,
    set_limits,
)

NOT_SET = {"hour": None, "day": None, "month": None}


@pytest.fixture
def kie(tmp_path, monkeypatch):
    with budget_env(tmp_path, monkeypatch) as transport:
        yield transport


@pytest.fixture
def api(kie):
    app = FastAPI()
    app.include_router(settings_router)
    app.include_router(byok_routes.router)
    return TestClient(app)


def spent(period="month"):
    return mcp_budget.status()[period]["spent_usd"]


def refused(payload) -> service.GenerationError:
    with pytest.raises(service.GenerationError) as exc:
        service.submit_generation(payload)
    return exc.value


def insert_job(created_at=None, *, status="COMPLETED", source="mcp", request=None, cost=None, remote="task_x"):
    """A stored job as an earlier version or an earlier day left it."""
    store = job_store.get_store()
    job = store.create_job(source=source, provider="kie", model="seedream-5-pro", request=request or {})
    job.update(status=status, cost=cost, remote_job_id=remote)
    if created_at is not None:
        job["created_at"] = created_at
    with sqlite3.connect(db.DB_PATH) as conn:
        store._write(conn, job, insert=False)
    return job


# ------------------------------------------------------------------ limits


@pytest.mark.parametrize("bad", [
    -1, -0.01, math.nan, math.inf, True, False, "5", [], {}, 10 ** 400,
])
def test_a_limit_must_be_a_finite_number_of_dollars(kie, api, bad):
    with pytest.raises(mcp_budget.InvalidLimits):
        mcp_budget.parse_limits({**NOT_SET, "day": bad})
    set_limits(day=3)
    body = json.dumps({"limits": {**NOT_SET, "day": bad}})
    reply = api.put("/api/mcp/budget", content=body)
    assert reply.status_code == 422
    assert reply.json()["ok"] is False and reply.json()["kind"] == "validation" and "day" in reply.json()["error"]
    assert mcp_budget.read_limits() == {**NOT_SET, "day": 3.0}


@pytest.mark.parametrize("body", [
    "", "nope", "[]", "{}", "null", '{"limits": null}', '{"limits": {}}', '{"limits": {"day": 1}}',
    '{"limits": {"hour": 1, "day": 1, "month": 1, "year": 1}}', b"\xff\xfe",
])
def test_a_malformed_budget_body_changes_nothing(kie, api, body):
    set_limits(hour=2)
    reply = api.put("/api/mcp/budget", content=body)
    assert reply.status_code == 422 and reply.json()["kind"] == "validation"
    assert mcp_budget.read_limits() == {**NOT_SET, "hour": 2.0}


def test_no_limits_is_the_default_and_reads_not_set(kie, api):
    expected = {"ok": True, "limits": NOT_SET, "mcp_budget": "not_set"}
    reply = api.get("/api/mcp/budget")
    assert reply.status_code == 200 and reply.json() == expected
    cleared = api.put("/api/mcp/budget", json={"limits": NOT_SET})
    assert cleared.status_code == 200 and cleared.json() == expected


def test_saved_limits_are_one_preference_and_survive_a_restart(kie, api):
    limits = {"hour": 0, "day": None, "month": 12.5}
    saved = api.put("/api/mcp/budget", json={"limits": limits})
    assert saved.status_code == 200 and saved.json() == api.get("/api/mcp/budget").json()
    body = saved.json()
    assert body["limits"] == limits and set(body["mcp_budget"]) == {"hour", "month"}
    assert set(body["mcp_budget"]["month"]) == {"limit_usd", "spent_usd", "remaining_usd", "resets_at"}
    with sqlite3.connect(settings_store.DB_PATH) as conn:  # what a new process reads
        rows = conn.execute("SELECT value FROM settings_app_prefs WHERE name = 'mcp_budget'").fetchall()
    assert [json.loads(r[0]) for r in rows] == [limits]


@pytest.mark.parametrize("bad", [
    "", "x", "null", "{}", '{"hour": 1}', '{"hour": -1, "day": null, "month": null}',
    '{"hour": NaN, "day": null, "month": null}', '{"hour": true, "day": null, "month": null}',
])
def test_the_generic_pref_route_refuses_an_invalid_budget(kie, api, bad):
    set_limits(day=1)
    reply = api.put("/api/settings/app-prefs/mcp_budget", json={"value": bad})
    assert reply.status_code == 400 and "mcp_budget" in reply.json()["detail"]
    assert mcp_budget.read_limits() == {**NOT_SET, "day": 1.0}


def test_the_generic_pref_route_accepts_a_valid_budget(kie, api):
    value = json.dumps({"hour": None, "day": 4, "month": None})
    assert api.put("/api/settings/app-prefs/mcp_budget", json={"value": value}).status_code == 200
    assert mcp_budget.read_limits() == {**NOT_SET, "day": 4.0}


def test_a_failed_save_is_reported_and_keeps_the_old_limits(kie, api, monkeypatch):
    set_limits(day=1)

    def locked(*a):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(settings_store, "set_app_pref", locked)
    reply = api.put("/api/mcp/budget", json={"limits": {**NOT_SET, "day": 9}})
    assert reply.status_code == 503 and reply.json()["kind"] == "budget_unavailable"
    assert mcp_budget.read_limits() == {**NOT_SET, "day": 1.0}


# ------------------------------------------------------------------ calendar windows


def local(text: str, zone: ZoneInfo, fold: int = 0) -> float:
    return datetime.fromisoformat(text).replace(tzinfo=zone, fold=fold).timestamp()


@pytest.mark.parametrize("zone,now,fold,period,start,end", [
    # New York: 02:00 -> 03:00 on 8 March, 02:00 -> 01:00 on 1 November.
    ("America/New_York", "2026-03-08T12:00", 0, "day", "2026-03-08T00:00:00-05:00", "2026-03-09T00:00:00-04:00"),
    ("America/New_York", "2026-11-01T12:00", 0, "day", "2026-11-01T00:00:00-04:00", "2026-11-02T00:00:00-05:00"),
    ("America/New_York", "2026-03-20T12:00", 0, "month", "2026-03-01T00:00:00-05:00", "2026-04-01T00:00:00-04:00"),
    ("America/New_York", "2026-12-31T23:59:59", 0, "month", "2026-12-01T00:00:00-05:00",
     "2027-01-01T00:00:00-05:00"),
    ("America/New_York", "2026-03-08T01:30", 0, "hour", "2026-03-08T01:00:00-05:00", "2026-03-08T03:00:00-04:00"),
    ("America/New_York", "2026-03-08T03:10", 0, "hour", "2026-03-08T03:00:00-04:00", "2026-03-08T04:00:00-04:00"),
    # The repeated hour is two windows, one hour each.
    ("America/New_York", "2026-11-01T01:30", 0, "hour", "2026-11-01T01:00:00-04:00", "2026-11-01T01:00:00-05:00"),
    ("America/New_York", "2026-11-01T01:30", 1, "hour", "2026-11-01T01:00:00-05:00", "2026-11-01T02:00:00-05:00"),
    # Havana changes at midnight: in 2025, 00:00 did not exist on 9 March and repeated on 2 November.
    # (2025, not 2026: tzdata dropped Havana's 2026 autumn change, so 2026 depends on its release.)
    ("America/Havana", "2025-03-09T05:00", 0, "day", "2025-03-09T01:00:00-04:00", "2025-03-10T00:00:00-04:00"),
    ("America/Havana", "2025-03-08T05:00", 0, "day", "2025-03-08T00:00:00-05:00", "2025-03-09T01:00:00-04:00"),
    ("America/Havana", "2025-11-02T00:30", 1, "day", "2025-11-02T00:00:00-04:00", "2025-11-03T00:00:00-05:00"),
    # Cairo goes from midnight back to 23:00, so 23:00 repeats on 30 October 2025.
    ("Africa/Cairo", "2025-10-30T23:30", 0, "hour", "2025-10-30T23:00:00+03:00", "2025-10-30T23:00:00+02:00"),
    ("Africa/Cairo", "2025-10-30T23:30", 1, "day", "2025-10-30T00:00:00+03:00", "2025-10-31T00:00:00+02:00"),
    # Lord Howe changes by half an hour: 02:00 -> 01:30 on 5 April, 02:00 -> 02:30 on 4 October.
    ("Australia/Lord_Howe", "2026-04-05T01:40", 1, "hour", "2026-04-05T01:00:00+11:00",
     "2026-04-05T02:00:00+10:30"),
    ("Australia/Lord_Howe", "2026-10-04T01:10", 0, "hour", "2026-10-04T01:00:00+10:30",
     "2026-10-04T02:30:00+11:00"),
    ("Australia/Lord_Howe", "2026-10-04T02:40", 0, "hour", "2026-10-04T02:30:00+11:00",
     "2026-10-04T03:00:00+11:00"),
    ("Asia/Kolkata", "2026-06-15T10:45", 0, "hour", "2026-06-15T10:00:00+05:30", "2026-06-15T11:00:00+05:30"),
])
def test_windows_follow_the_local_calendar_across_clock_changes(zone, now, fold, period, start, end):
    tz = ZoneInfo(zone)
    assert mcp_budget.window(period, local(now, tz, fold), tz) == (
        datetime.fromisoformat(start).timestamp(), datetime.fromisoformat(end).timestamp())


@pytest.mark.parametrize("zone,day", [("America/New_York", "2026-03-08"), ("America/New_York", "2026-11-01"),
                                      ("America/Havana", "2025-03-09"), ("America/Havana", "2025-11-02"),
                                      ("Africa/Cairo", "2025-10-30"),
                                      ("Australia/Lord_Howe", "2026-04-05"),
                                      ("Australia/Lord_Howe", "2026-10-04")])
def test_every_minute_is_in_its_window_and_hours_do_not_overlap(zone, day):
    tz = ZoneInfo(zone)
    first = local(f"{day}T00:00", tz) - 3600
    hours = set()
    for minute in range(27 * 60):
        now = first + minute * 60
        for period in ("hour", "day", "month"):
            start, end = mcp_budget.window(period, now, tz)
            assert start <= now < end
        hours.add(mcp_budget.window("hour", now, tz))
    ordered = sorted(hours)
    assert all(a[1] == b[0] for a, b in zip(ordered, ordered[1:], strict=False))


def test_the_servers_own_time_zone_is_the_default(monkeypatch):
    if not hasattr(time, "tzset"):
        pytest.skip("this platform cannot change the process time zone")
    monkeypatch.setenv("TZ", "America/New_York")
    time.tzset()
    try:
        tz = ZoneInfo("America/New_York")
        for text, fold in (("2026-03-08T12:00", 0), ("2026-03-08T01:30", 0), ("2026-11-01T01:30", 0),
                           ("2026-11-01T01:30", 1), ("2026-11-01T12:00", 0)):
            now = local(text, tz, fold)
            for period in ("hour", "day", "month"):
                assert mcp_budget.window(period, now, None) == mcp_budget.window(period, now, tz)
    finally:
        monkeypatch.undo()
        time.tzset()


def test_the_status_counts_each_window_and_says_when_it_resets(kie, monkeypatch):
    tz = ZoneInfo("America/New_York")
    monkeypatch.setattr(mcp_budget, "time_zone", tz)
    monkeypatch.setattr(mcp_budget, "clock", lambda: local("2026-11-01T01:30", tz, 1))
    for when, fold, usd in (("2026-11-01T01:00", 1, 0.1), ("2026-11-01T01:59:59", 0, 0.2),
                            ("2026-11-01T00:00", 0, 0.4), ("2026-10-31T23:59:59", 0, 0.8)):
        insert_job(local(when, tz, fold), cost={"amount": usd, "unit": "usd", "usd_equivalent": None})
    set_limits(hour=1, day=0.5, month=None)
    assert mcp_budget.status() == {
        "hour": {"limit_usd": 1.0, "spent_usd": 0.1, "remaining_usd": 0.9,
                 "resets_at": "2026-11-01T02:00:00-05:00"},
        "day": {"limit_usd": 0.5, "spent_usd": 0.7, "remaining_usd": 0.0,  # never below 0
                "resets_at": "2026-11-02T00:00:00-05:00"},
    }


# ------------------------------------------------------------------ what a job counts

CREDITS = {"amount": 10, "unit": "credits", "usd_equivalent": 0.05}
USD = {"amount": 0.07, "unit": "USD", "usd_equivalent": None}
UNKNOWN = {"amount": 10, "unit": "points", "usd_equivalent": None}
SENT = {"provider_request": {"method": "POST", "url": "https://x", "body": {}}}


def counted(status, *, cost=None, remote=None, estimate=0.2, **request):
    if estimate is not None:
        request["estimate_usd"] = estimate
    return float(mcp_budget.counted_usd({"status": status, "cost": cost, "remote_job_id": remote,
                                         "request": request}))


def test_every_job_status_has_a_counting_rule():
    assert set(mcp_budget.ESTIMATE_COUNTS) == set(JobStatus)


@pytest.mark.parametrize("status", list(JobStatus))
def test_the_actual_cost_wins_in_every_status(status):
    assert counted(status, cost=CREDITS) == 0.05
    assert counted(status, cost=USD) == 0.07
    assert counted(status, cost={**USD, "amount": 0}) == 0
    assert counted(status, cost=CREDITS, estimate=None) == 0.05


@pytest.mark.parametrize("status", list(JobStatus))
def test_a_job_that_may_have_been_sent_counts_its_estimate_in_every_status(status):
    assert counted(status, **SENT) == 0.2
    assert counted(status, remote="task_1") == 0.2
    assert counted(status, cost=UNKNOWN) == 0.2  # charged, but the dollars are not known


@pytest.mark.parametrize("status,expected", [
    (JobStatus.QUEUED, 0.2), (JobStatus.RUNNING, 0.2),  # reserved: it is about to be sent
    (JobStatus.COMPLETED, 0.2),
    (JobStatus.FAILED, 0), (JobStatus.CANCELLED, 0), (JobStatus.TIMED_OUT, 0),
])
def test_a_job_that_was_certainly_never_sent(status, expected):
    assert counted(status) == expected
    assert counted(status, remote="") == expected


@pytest.mark.parametrize("status", list(JobStatus))
def test_an_older_job_without_an_estimate_counts_only_its_actual_cost(status):
    assert counted(status, estimate=None, remote="task_1", **SENT) == 0
    assert counted(status, estimate=None, cost=UNKNOWN) == 0


@pytest.mark.parametrize("bad", ["0.2", -1, math.nan, True, {}])
def test_an_unreadable_estimate_is_an_error_not_zero(bad):
    with pytest.raises(ValueError):
        counted(JobStatus.RUNNING, estimate=bad)


# ------------------------------------------------------------------ the check


def test_pipeline_jobs_are_neither_counted_nor_limited(kie):
    insert_job(source="pipeline", cost=CREDITS)
    set_limits(hour=0, day=0, month=0)
    job = service.submit_generation(image_payload(source="pipeline"))
    assert spent() == 0 and "estimate_usd" not in job["request"]


def test_existing_mcp_jobs_count(kie):
    insert_job(cost=CREDITS)
    set_limits(month=1)
    assert spent() == 0.05


def test_the_estimate_is_the_backends_own_and_survives_the_request_rewrite(kie):
    payload = image_payload(estimate_usd=0.0, estimate={"amount": 0, "unit": "usd"})
    job = service.submit_generation(payload)  # no limits yet: it is saved anyway
    assert job["request"]["estimate_usd"] == IMAGE_USD
    assert IMAGE_USD == pricing.estimate_response(image_payload())["estimate"]["usd_equivalent"]
    kie.gate.set()
    final = service.wait_for_job(job["job_id"], WAIT)
    assert final["status"] == "FAILED" and final["request"]["provider_request"]["body"]
    assert final["request"]["estimate_usd"] == IMAGE_USD
    set_limits(day=1)
    assert spent("day") == IMAGE_USD  # limits set later count it


def test_the_actual_charge_replaces_the_reservation(kie):
    set_limits(day=1)
    kie.record = {"state": "fail", "failMsg": "no", "creditsConsumed": 2}
    job = service.submit_generation(image_payload())
    assert spent("day") == IMAGE_USD
    kie.gate.set()
    assert service.wait_for_job(job["job_id"], WAIT)["cost"]["usd_equivalent"] == 0.01
    assert spent("day") == 0.01


def test_a_refusal_names_the_limits_and_sends_nothing(kie, api, monkeypatch):
    tz = ZoneInfo("Asia/Jerusalem")
    now = local("2026-12-01T10:15", tz)
    monkeypatch.setattr(mcp_budget, "time_zone", tz)
    monkeypatch.setattr(mcp_budget, "clock", lambda: now)
    insert_job(now - 60, cost={"amount": 0.02, "unit": "usd", "usd_equivalent": None})
    set_limits(hour=0.05, day=0.03, month=5)
    reply = api.post("/api/generation/submit", json=image_payload())
    assert reply.status_code == 402
    body = reply.json()
    assert body["ok"] is False and body["kind"] == "budget_exceeded" and body["issues"] == []
    assert body["budget"] == {"requested_usd": IMAGE_USD, "exceeded": [
        {"period": "hour", "limit_usd": 0.05, "spent_usd": 0.02, "remaining_usd": 0.03,
         "resets_at": "2026-12-01T11:00:00+02:00"},
        {"period": "day", "limit_usd": 0.03, "spent_usd": 0.02, "remaining_usd": 0.01,
         "resets_at": "2026-12-02T00:00:00+02:00"}]}
    for text in ("hour", "day", "$0.035", "$0.03", "$0.01", "2026-12-01T11:00:00+02:00"):
        assert text in body["error"]
    assert len(all_jobs()) == 1 and kie.creates == []


def test_exactly_the_remaining_amount_is_allowed(kie):
    set_limits(month=3 * IMAGE_USD)  # 0.10500000000000001 as a float
    for _ in range(3):
        service.submit_generation(image_payload())
    assert mcp_budget.status()["month"]["remaining_usd"] == 0
    assert refused(image_payload()).kind == "budget_exceeded"
    assert len(all_jobs()) == 3


def test_float_rounding_does_not_refuse_an_exact_fit(kie):
    for _ in range(2):
        insert_job(cost={"amount": 0.1, "unit": "usd", "usd_equivalent": None})
    set_limits(day=0.3)
    mcp_budget.check([0.1])
    with pytest.raises(mcp_budget.BudgetError):
        mcp_budget.check([0.1001])


def test_zero_blocks_free_generations_too_but_a_used_up_limit_does_not(kie):
    set_limits(day=0)
    with pytest.raises(mcp_budget.BudgetError) as exc:
        mcp_budget.check([0.0])
    assert exc.value.kind == "budget_exceeded"
    insert_job(cost={"amount": 2, "unit": "usd", "usd_equivalent": None})
    set_limits(day=1)
    mcp_budget.check([0.0])



def test_with_a_limit_a_job_without_an_estimate_is_blocked(kie, api, monkeypatch):
    monkeypatch.setattr(pricing, "estimate_response", lambda payload, **kw: {"estimate": {
        "amount": 4, "unit": "credits", "usd_equivalent": None}})
    allowed = service.submit_generation(image_payload())
    assert allowed["request"]["estimate_usd"] is None  # no limits: not the budget's business
    set_limits(month=100)
    reply = api.post("/api/generation/submit", json=image_payload(allow_unknown_cost=True))
    assert reply.status_code == 402 and reply.json()["kind"] == "budget_unknown_cost"
    assert len(all_jobs()) == 1


def test_a_usd_unit_estimate_counts_as_dollars(kie, monkeypatch):
    monkeypatch.setattr(pricing, "estimate_response", lambda payload, **kw: {"estimate": {
        "amount": 0.4, "unit": "USD", "usd_equivalent": None}})
    assert service.submit_generation(image_payload())["request"]["estimate_usd"] == 0.4


@pytest.mark.parametrize("estimate", [
    {"amount": 1, "unit": "credits", "usd_equivalent": math.nan},
    {"amount": -1, "unit": "usd", "usd_equivalent": None},
    {"amount": True, "unit": "usd", "usd_equivalent": None},
    None,
])
def test_an_unusable_estimate_is_unknown(estimate):
    assert mcp_budget.usd_value(estimate) is None


@pytest.mark.parametrize("estimate", [
    None, {"amount": 4, "unit": "credits", "usd_equivalent": None}, {"amount": 4, "unit": "USD"},
    {"amount": 4, "unit": "usd", "usd_equivalent": 0}, {"amount": 205.0, "unit": "credits", "usd_equivalent": 1.025},
])
def test_dollars_are_read_as_the_mcp_server_reads_them(estimate):
    from blockflow_mcp.tools_generation import estimate_usd

    assert mcp_budget.usd_value(estimate) == estimate_usd(estimate)


@pytest.mark.parametrize("payload", [
    image_payload(),
    image_payload(model="wan-3.0", mode="text_to_video", params={"prompt": "a fox", "duration": 8,
                                                                "resolution": "720P"}),
    image_payload(model="seedream-5-flash", mode="image_to_image",
                  references=[{"kind": "image", "url": "https://x.test/a.png"}] * 2),
])
def test_the_reserved_estimate_is_the_one_the_estimate_route_gives(kie, api, payload):
    route = api.post("/api/generation/estimate", json=payload).json()["estimate"]
    job = api.post("/api/generation/submit", json=payload).json()["job"]
    assert route is not None and job["request"]["estimate_usd"] == route["usd_equivalent"]


def test_a_pricing_crash_is_an_unknown_cost(kie, monkeypatch):
    def broken(payload, **kw):
        raise RuntimeError("broken price list")

    monkeypatch.setattr(pricing, "estimate_response", broken)
    assert service.submit_generation(image_payload())["request"]["estimate_usd"] is None
    set_limits(day=1)
    assert refused(image_payload()).kind == "budget_unknown_cost"


# ------------------------------------------------------------------ reference videos

URL_VIDEO = {"kind": "video", "url": "https://x.test/a.mp4"}


@pytest.fixture
def ffprobe(monkeypatch):
    fake = FakeFfprobe()
    monkeypatch.setattr(subprocess, "run", fake)
    return fake


def local_video(name="clip.mp4", **extra):
    (references.output_root() / name).write_bytes(b"video")
    return {"kind": "video", "local": f"/outputs/{name}", **extra}


def omni(*refs, **overrides):
    return image_payload(**{"model": "seedance-2.5", "mode": "omni_reference_to_video",
                            "params": {"prompt": "a red fox runs"}, "references": list(refs), **overrides})


def route_usd(payload, seconds):
    """What the estimate route says when every video has this length."""
    refs = [{**r, "duration_s": seconds} if r["kind"] == "video" else r for r in payload["references"]]
    return pricing.estimate_response({**payload, "references": refs})["estimate"]["usd_equivalent"]


def test_a_measured_local_video_reserves_the_full_price(kie, ffprobe):
    payload = omni(local_video())
    set_limits(day=2.84)
    assert refused(payload).kind == "budget_exceeded" and all_jobs() == []
    set_limits(day=2.85)
    job = service.submit_generation(payload)
    assert job["request"]["estimate_usd"] == route_usd(payload, 10) == 2.85 == spent("day")
    command, options = ffprobe.calls[-1]
    assert command[-1] == str((references.output_root() / "clip.mp4").resolve())
    assert command[command.index("-protocol_whitelist") + 1] == "file"  # a playlist cannot open a URL
    assert 0 < options["timeout"] <= 5


@pytest.mark.parametrize("claimed", [0.1, 2, 10, 25])
def test_a_length_in_the_payload_is_never_used(kie, ffprobe, claimed):
    set_limits(month=100)
    if claimed >= 2:  # shorter ones are refused by validation, as before
        payload = omni(local_video(duration_s=claimed))
        assert service.submit_generation(payload)["request"]["estimate_usd"] == 2.85
        assert refused(omni({**URL_VIDEO, "duration_s": claimed})).kind == "budget_unknown_cost"
    else:
        assert refused(omni(local_video(duration_s=claimed))).kind == "validation"
        assert ffprobe.calls == []


def test_a_measured_length_just_over_the_limit_is_still_priced(kie, ffprobe):
    """A container often runs slightly long. The length is for the price, not a new validation."""
    ffprobe.default = "30.04\n"
    cost = service.submit_generation(omni(local_video()))["request"]["estimate_usd"]
    assert cost == pytest.approx(route_usd(omni(local_video()), 30), rel=0.01) and cost > 2.85


@pytest.mark.parametrize("outcome", [
    FileNotFoundError("ffprobe"), PermissionError("ffprobe"), subprocess.TimeoutExpired("ffprobe", 3), 1,
    "", "N/A\n", "nan", "inf", "-inf", "0", "-5", "ten", "10\n10", "1e999",
])
def test_a_length_that_cannot_be_measured_is_an_unknown_cost(kie, api, ffprobe, outcome):
    ffprobe.default = outcome
    payload = omni(local_video(duration_s=5))
    allowed = service.submit_generation(payload)  # no limits: allowed, as before
    assert allowed["request"]["estimate_usd"] is None
    set_limits(month=100)
    reply = api.post("/api/generation/submit", json=payload)
    assert reply.status_code == 402 and reply.json()["kind"] == "budget_unknown_cost"
    assert "length of a reference video" in reply.json()["error"]
    assert len(all_jobs()) == 1


def test_a_url_video_is_never_measured_or_downloaded(kie, api, ffprobe):
    for ref in (URL_VIDEO, {**URL_VIDEO, "duration_s": 5}, {**URL_VIDEO, "url": "asset://video-1"}):
        set_limits()
        assert service.submit_generation(omni(ref))["request"]["estimate_usd"] is None
        set_limits(month=100)
        err = refused(omni(ref))
        assert err.kind == "budget_unknown_cost" and "length of a reference video" in err.message
    assert ffprobe.calls == []


def test_one_unmeasured_video_among_several_is_enough(kie, ffprobe):
    set_limits(month=100)
    assert refused(omni(local_video(), URL_VIDEO)).kind == "budget_unknown_cost"
    ffprobe.outcomes["b.mp4"] = "4.0\n"
    job = service.submit_generation(omni(local_video("a.mp4"), local_video("b.mp4"), local_video("a.mp4")))
    payload = omni({**URL_VIDEO, "duration_s": 24})  # 10 + 4 + 10
    assert job["request"]["estimate_usd"] == pricing.estimate_response(payload)["estimate"]["usd_equivalent"]
    assert ffprobe.files() == ["clip.mp4", "a.mp4", "b.mp4"]  # a file used twice is measured once


def test_a_symlink_out_of_the_output_folder_is_not_measured(kie, ffprobe, tmp_path):
    outside = tmp_path / "secret.mp4"
    outside.write_bytes(b"video")
    (references.output_root() / "link.mp4").symlink_to(outside)
    assert refused(omni({"kind": "video", "local": "/outputs/link.mp4"})).kind == "validation"
    assert ffprobe.calls == []


def test_every_price_that_bills_input_seconds_needs_the_length(kie):
    affected = set()
    for model in ledger.catalog_payload(set())["models"]:
        for provider in ("kie", "piapi"):
            payload = omni(URL_VIDEO, model=model["id"], provider=provider)
            if pricing.estimate_response(payload)["estimate"] is None:
                continue
            affected.add((provider, model["id"]))
            unknown = pricing.estimate_response(payload, video_lengths=[None])
            assert unknown["estimate"] is None
            assert unknown["unavailable"]["code"] == pricing.INPUT_VIDEO_LENGTH_UNKNOWN
            known = pricing.estimate_response(payload, video_lengths=[10.0])["estimate"]
            assert known["confidence"] == "listed" and known["usd_equivalent"] == route_usd(payload, 10)
    assert len(affected) == 11


@pytest.mark.parametrize("payload", [
    image_payload(),
    image_payload(model="wan-3.0", mode="text_to_video", params={"prompt": "a red fox"}),
    omni({"kind": "image", "url": "https://x.test/a.png"}),
])
def test_a_price_that_does_not_depend_on_a_video_is_unaffected(kie, ffprobe, payload):
    set_limits(month=100)
    expected = pricing.estimate_response(payload)["estimate"]["usd_equivalent"]
    assert service.submit_generation(payload)["request"]["estimate_usd"] == expected
    assert ffprobe.calls == []


def test_a_price_that_is_partial_for_another_reason_keeps_its_estimate():
    for model in ledger.catalog_payload(set())["models"]:
        payload = {"provider": "piapi", "model": model["id"], "mode": "image_to_image", "params": {},
                   "references": [{"kind": "image", "url": "https://x.test/a.png", "width": 1024, "height": 1024}]}
        estimate = pricing.estimate_response(payload)["estimate"]
        if estimate and estimate["confidence"] == "partial":
            assert pricing.estimate_response(payload, video_lengths=[None])["estimate"] == estimate
            return
    raise AssertionError("no PiAPI upscale price was found")


def test_without_a_listed_price_the_length_is_not_blamed(kie, ffprobe):
    set_limits(month=100)
    err = refused(omni(URL_VIDEO, model="kling-4.0-flash"))
    assert err.kind == "budget_unknown_cost" and "reference video" not in err.message


def test_pipeline_jobs_and_the_estimate_route_never_run_ffprobe(kie, api, ffprobe):
    payload = omni(local_video())
    route = api.post("/api/generation/estimate", json=payload).json()["estimate"]
    assert route["usd_equivalent"] == 0.95 and route["confidence"] == "partial"  # as before
    job = service.submit_generation({**payload, "source": "pipeline"})
    assert "estimate_usd" not in job["request"] and ffprobe.calls == []


def test_stored_and_sent_references_are_unchanged(kie, monkeypatch, ffprobe):
    sent = []
    real = service.media.prepare_references
    monkeypatch.setattr(service.media, "prepare_references",
                        lambda refs, *a, **k: sent.extend(refs) or real(refs, *a, **k))
    ref = local_video(duration_s=5)
    job = service.submit_generation(omni(ref))
    kie.gate.set()
    final = service.wait_for_job(job["job_id"], WAIT)
    assert job["request"]["references"] == final["request"]["references"] == [ref]
    assert [(r.url, r.duration_s) for r in sent] == [("/outputs/clip.mp4", 5)]
    assert UPLOADED_URL in json.dumps(kie.creates[0])
    assert final["request"]["estimate_usd"] == 2.85


def test_slow_files_cannot_hold_a_submit_for_long(kie, monkeypatch, ffprobe):
    now = [0.0]

    def slow(command, **kwargs):
        now[0] += kwargs["timeout"]
        raise subprocess.TimeoutExpired(command, kwargs["timeout"])

    monkeypatch.setattr(subprocess, "run", slow)
    monkeypatch.setattr(service, "monotonic", lambda: now[0])
    lengths = service._VideoLengths()
    paths = [local_video(f"{i}.mp4")["local"] for i in range(40)]
    assert [lengths.of(path) for path in paths] == [None] * 40
    assert now[0] <= service.VIDEO_PROBE_TOTAL_S < 30  # well inside the MCP's 60 s


# ------------------------------------------------------------------ fail closed


@pytest.mark.parametrize("stored", ["", "{", "null", "[]", '{"day": 5}', '{"hour": null, "day": -5, "month": null}'])
def test_a_corrupt_setting_blocks_mcp_submits_and_never_reads_not_set(kie, api, stored):
    settings_store.set_app_pref(mcp_budget.PREF, stored)
    reply = api.get("/api/mcp/budget")
    assert reply.status_code == 503
    assert reply.json()["kind"] == "budget_unavailable" and reply.json()["limits"] is None
    submit = api.post("/api/generation/submit", json=image_payload())
    assert submit.status_code == 409 and submit.json()["kind"] == "budget_unavailable"
    assert all_jobs() == [] and kie.creates == []
    service.submit_generation(image_payload(source="pipeline"))  # pipelines are not affected
    assert api.put("/api/mcp/budget", json={"limits": NOT_SET}).status_code == 200  # the way out
    service.submit_generation(image_payload())


def test_an_unreadable_settings_database_blocks_mcp_submits(kie, monkeypatch):
    def broken(*a, **k):
        raise sqlite3.OperationalError("no such table: settings_app_prefs")

    monkeypatch.setattr(settings_store, "get_app_pref", broken)
    assert refused(image_payload()).kind == "budget_unavailable"
    assert all_jobs() == []


def test_unreadable_spending_blocks_mcp_submits(kie, api):
    insert_job(request={"estimate_usd": "lots"})
    service.submit_generation(image_payload())  # no limits: spending is not needed
    set_limits(day=100)
    reply = api.get("/api/mcp/budget")
    assert reply.status_code == 503 and reply.json()["limits"] == {**NOT_SET, "day": 100.0}
    assert refused(image_payload()).kind == "budget_unavailable"
    saved = api.put("/api/mcp/budget", json={"limits": {**NOT_SET, "day": 50}})
    assert saved.status_code == 200 and saved.json()["mcp_budget"] == "unavailable"


def test_a_corrupt_job_row_blocks_mcp_submits(kie):
    job = insert_job()
    set_limits(day=100)
    with sqlite3.connect(db.DB_PATH) as conn:
        conn.execute("UPDATE generation_jobs SET data = '{' WHERE job_id = ?", (job["job_id"],))
    assert refused(image_payload()).kind == "budget_unavailable"
    assert kie.creates == []


# ------------------------------------------------------------------ overspending: retries, races, restarts


def test_a_repeated_request_id_returns_the_active_job_without_a_new_check(kie):
    set_limits(day=IMAGE_USD)
    first = service.submit_generation(image_payload(client_request_id="same"))
    set_limits(day=0)
    again = service.submit_generation(image_payload(client_request_id="same"))
    assert again["job_id"] == first["job_id"] and len(all_jobs()) == 1
    assert spent("day") == IMAGE_USD


def test_simultaneous_submits_cannot_overspend(kie):
    set_limits(hour=3 * IMAGE_USD, month=100)
    barrier = threading.Barrier(12)

    def submit(_):
        barrier.wait(WAIT)
        try:
            return service.submit_generation(image_payload())["job_id"]
        except service.GenerationError as err:
            return err.kind

    with ThreadPoolExecutor(12) as pool:
        results = list(pool.map(submit, range(12)))
    assert results.count("budget_exceeded") == 9
    assert len(all_jobs()) == 3 and spent() == pytest.approx(3 * IMAGE_USD)
    kie.gate.set()
    for job in all_jobs():
        service.wait_for_job(job["job_id"], WAIT)
    assert len(kie.creates) == 3


def restart(monkeypatch):
    """What a new process sees: no workers, a new store on the same file."""
    monkeypatch.setattr(job_store, "_default_store", None)
    return service.resume_pending()


def test_a_restart_keeps_what_may_have_been_sent_and_frees_what_was_not(kie, monkeypatch):
    set_limits(day=1)
    request = {"estimate_usd": 0.2}
    never = insert_job(status="QUEUED", remote=None, request=request)
    in_flight = insert_job(status="RUNNING", remote=None, request={**request, **SENT})
    accepted = insert_job(status="RUNNING", remote="task_9", request=request)
    assert spent("day") == pytest.approx(0.6)
    summary = restart(monkeypatch)
    assert set(summary["failed"]) == {never["job_id"], in_flight["job_id"]}
    assert summary["resumed"] == [accepted["job_id"]]
    assert spent("day") == 0.4
    assert refused(image_payload(model="wan-3.0", mode="text_to_video")).kind == "budget_exceeded"  # $0.80
    assert kie.creates == []


def test_a_cancel_before_the_request_is_built_frees_the_reservation(kie, monkeypatch):
    building, go = threading.Event(), threading.Event()
    real = service.media.prepare_references

    def slow(*args, **kwargs):
        building.set()
        go.wait(WAIT)
        return real(*args, **kwargs)

    monkeypatch.setattr(service.media, "prepare_references", slow)
    set_limits(day=1)
    job = service.submit_generation(image_payload())
    assert building.wait(WAIT)
    job_store.get_store().request_cancel(job["job_id"])
    go.set()
    final = service.wait_for_job(job["job_id"], WAIT)
    assert final["status"] == "CANCELLED" and kie.creates == []
    assert spent("day") == 0


@pytest.mark.parametrize("error", [ProviderError("timeout", "No answer."), ProviderError("network", "Reset.")])
def test_a_submit_that_may_have_arrived_keeps_its_estimate(kie, error):
    kie.create_error = error
    set_limits(day=1)
    job = service.submit_generation(image_payload())
    final = service.wait_for_job(job["job_id"], WAIT)
    assert final["status"] == "FAILED" and final["remote_job_id"] is None
    assert spent("day") == IMAGE_USD
