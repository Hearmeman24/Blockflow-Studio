"""MCP cost checks with reference videos: estimate_cost, max_cost_usd and
max_total_cost_usd use the length the backend measures, as the MCP budget does.

The tools run against the real estimate route. Validation and submit are
faked, so nothing is queued, sent or charged."""

from __future__ import annotations

import json
import subprocess
from urllib.parse import urlsplit

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.byok import ledger, pricing, references, service
from backend.byok import routes as byok_routes
from blockflow_mcp import client as mcp_client
from blockflow_mcp.client import BackendClient
from blockflow_mcp.tools_generation import estimate_cost, generate, generate_batch
from tests.budget_fakes import FakeFfprobe, budget_env
from tests.mcp_fakes import BASE

OMNI = {"provider": "kie", "model": "seedance-2.5", "mode": "omni_reference_to_video", "duration": 5,
        "resolution": "720p"}
FULL_PRICE = 2.85  # 5 s of output and a 10 s reference video; 0.95 when the video counts as 0 s
CLIP = {"kind": "video", "path": "/outputs/clip.mp4"}
URL = {"kind": "video", "url": "https://x.test/a.mp4"}


@pytest.fixture
def ffprobe(monkeypatch):
    fake = FakeFfprobe()  # 10 s for every file
    monkeypatch.setattr(subprocess, "run", fake)
    return fake


@pytest.fixture
def api(tmp_path, monkeypatch, ffprobe):
    with budget_env(tmp_path, monkeypatch):
        (references.output_root() / "clip.mp4").write_bytes(b"video")
        app = FastAPI()
        app.include_router(byok_routes.router)
        yield TestClient(app)


@pytest.fixture
def submits(api):
    sent = []

    def transport(method, url, headers, body, timeout):
        path = urlsplit(url).path
        if path == "/api/generation/validate":
            return 200, b'{"ok": true, "issues": []}'
        if path.startswith("/api/generation/submit"):
            sent.append(path)
            jobs = [{"job_id": f"job{i}", "status": "QUEUED"} for i in range(len(json.loads(body).get("items", [1])))]
            return 200, json.dumps({"ok": True, "job": jobs[0], "jobs": jobs}).encode()
        reply = api.request(method, path, content=body, headers=headers)
        return reply.status_code, reply.content

    mcp_client.set_client(BackendClient(BASE, transport=transport))
    yield sent
    mcp_client.set_client(None)


def test_estimate_cost_counts_the_measured_length(submits, ffprobe):
    result = estimate_cost(**OMNI, references=[CLIP])
    assert result["usd"] == FULL_PRICE and result["estimate"]["confidence"] == "listed"
    assert ffprobe.files() == ["clip.mp4"]


def test_estimate_cost_still_prices_an_incomplete_request(submits):
    assert estimate_cost(**OMNI, prompt="", references=[CLIP])["usd"] == FULL_PRICE


def test_generate_refuses_a_video_whose_real_price_is_above_the_cap(submits):
    result = generate(**OMNI, prompt="a red fox", references=[CLIP], max_cost_usd=1)
    assert result["ok"] is False and result["error"]["kind"] == "over_budget"
    assert result["error"]["usd"] == FULL_PRICE and submits == []
    assert generate(**OMNI, prompt="a red fox", references=[CLIP], max_cost_usd=3)["ok"] is True
    assert len(submits) == 1


def test_generate_batch_caps_use_the_measured_length(submits):
    items = [{"prompt": "a red fox", "references": [CLIP]}, {"prompt": "a blue fox", "references": [CLIP]}]
    each = generate_batch(**OMNI, items=items, max_cost_usd=1)
    assert each["error"]["kind"] == "over_budget" and each["error"]["item"] == 0
    total = generate_batch(**OMNI, items=items, max_total_cost_usd=3)
    assert total["error"]["kind"] == "over_budget" and total["error"]["usd"] == 2 * FULL_PRICE
    assert submits == []
    assert generate_batch(**OMNI, items=items, max_total_cost_usd=6)["estimate_total_usd"] == 2 * FULL_PRICE


@pytest.mark.parametrize("ref,outcome", [
    (URL, "10.0\n"), (CLIP, FileNotFoundError("ffprobe")), (CLIP, subprocess.TimeoutExpired("ffprobe", 3)),
    (CLIP, 1), (CLIP, "N/A\n"),
])
def test_a_length_that_cannot_be_measured_has_no_estimate(submits, ffprobe, ref, outcome):
    ffprobe.default = outcome
    estimate = estimate_cost(**OMNI, references=[ref])
    assert estimate["ok"] is True and estimate["usd"] is None and estimate["estimate"] is None
    assert estimate["unavailable"]["code"] == pricing.INPUT_VIDEO_LENGTH_UNKNOWN
    for result in (generate(**OMNI, prompt="a red fox", references=[ref], max_cost_usd=100),
                   generate_batch(**OMNI, items=[{"prompt": "a red fox", "references": [ref]}], max_cost_usd=100)):
        assert result["error"]["kind"] == "unknown_cost" and "could not be measured" in result["error"]["message"]
    assert submits == []
    assert generate(**OMNI, prompt="a red fox", references=[ref], allow_unknown_cost=True)["ok"] is True
    if ref is URL:
        assert ffprobe.calls == []


def test_the_mcp_estimate_is_what_the_budget_reserves_for_every_affected_price(api):
    affected = 0
    for model in ledger.catalog_payload(set())["models"]:
        for provider in ("kie", "piapi"):
            payload = {"provider": provider, "model": model["id"], "mode": "omni_reference_to_video",
                       "params": {"prompt": "a red fox runs"}, "source": "mcp",
                       "references": [{"kind": "video", "local": "/outputs/clip.mp4"}]}
            studio = api.post("/api/generation/estimate", json={**payload, "source": "pipeline"}).json()["estimate"]
            if studio is None:
                continue
            plan, _ = service._parse(payload)
            service._set_estimates([plan])
            estimate = api.post("/api/generation/estimate", json=payload).json()["estimate"]
            assert estimate["usd_equivalent"] == plan.estimate_usd > studio["usd_equivalent"]
            affected += 1
    assert affected == 11


@pytest.mark.parametrize("claimed", [None, 0.5, 4, "x"])
def test_a_length_in_an_mcp_estimate_request_is_never_used(api, claimed):
    payload = {"provider": "kie", "model": "seedance-2.5", "mode": "omni_reference_to_video", "source": "mcp",
               "params": {"prompt": "a red fox", "duration": 5, "resolution": "720p"},
               "references": [{"kind": "video", "local": "/outputs/clip.mp4", "duration_s": claimed}]}
    estimate = api.post("/api/generation/estimate", json=payload).json()["estimate"]
    assert estimate is None or estimate["usd_equivalent"] == FULL_PRICE  # an invalid length is never a lower price


@pytest.mark.parametrize("bad", [None, "x", [None], ["x"], [{}], [{"kind": "video", "local": "/outputs/../x.mp4"}]])
def test_malformed_references_in_an_mcp_estimate_are_not_an_error(api, ffprobe, bad):
    reply = api.post("/api/generation/estimate", json={
        "provider": "kie", "model": "seedance-2.5", "mode": "omni_reference_to_video", "source": "mcp",
        "params": {"prompt": "a red fox"}, "references": bad})
    assert reply.status_code == 200 and reply.json()["ok"] is True
    assert ffprobe.calls == []


@pytest.mark.parametrize("extra", [{}, {"source": "pipeline"}])
def test_studios_own_estimates_do_not_change(api, ffprobe, extra):
    payload = {"provider": "kie", "model": "seedance-2.5", "mode": "omni_reference_to_video", **extra,
               "params": {"prompt": "a red fox", "duration": 5, "resolution": "720p"},
               "references": [{"kind": "video", "local": "/outputs/clip.mp4"}]}
    reply = api.post("/api/generation/estimate", json=payload).json()
    assert reply == {"ok": True, **pricing.estimate_response(payload)}
    assert reply["estimate"]["usd_equivalent"] == 0.95 and ffprobe.calls == []
