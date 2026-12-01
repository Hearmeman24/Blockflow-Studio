"""Remote ComfyUI through its HTTP routes: connection, discovery and readiness.
The pod is a fake at the HTTP transport."""
from __future__ import annotations

import asyncio
import json
import logging
import threading

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from remote_comfyui_fakes import (
    BAD_LOCATIONS,
    HOST,
    ORIGIN,
    POD_ID,
    RATIOS,
    SECRET,
    SECRET_HOST,
    STATS,
    FakePod,
    LoopbackTransport,
    a_pod,
    lora_manifest,
    manifest,
    ok,
    redirect_server,
    unkeyed_names,
    workflow,
)

from backend import origin_guard, settings_store
from backend.remote_comfyui import connection, discovery, routes, service
from backend.remote_comfyui.client import HttpResponse, PodClient, PodError
from backend.remote_comfyui.manifest import parse_manifest

LISTING = "/userdata?dir=workflows&recurse=true"
BASE = "/api/remote-comfyui"
PREF = settings_store.REMOTE_COMFYUI_CONNECTION_PREF
POD_KEY = a_pod().key
DIGEST = parse_manifest(manifest()).digest
NOT_CONFIGURED = {"status": "not_configured", "configured": False, "label": None, "key": None}
CONFIGURED = {"status": "configured", "configured": True, "label": "RunPod …56gh, port 8188", "key": POD_KEY}


@pytest.fixture
def pod(tmp_path, monkeypatch):
    monkeypatch.setattr(settings_store, "DB_PATH", tmp_path / "settings.db")
    settings_store.init_db()
    monkeypatch.setattr(connection, "_new_secret", lambda: SECRET)
    fake = FakePod()
    monkeypatch.setattr(service, "transport", fake)
    return fake


@pytest.fixture
def client(pod):
    app = FastAPI()
    origin_guard.install(app)
    app.include_router(routes.router)
    return TestClient(app)


@pytest.fixture
def connected(client):
    connection.save(ORIGIN)
    return client


def workflows(client):
    r = client.get(f"{BASE}/workflows")
    assert r.status_code == 200, r.text
    return r.json()


def readiness(client, workflow_id="test-i2v"):
    r = client.get(f"{BASE}/workflows/{workflow_id}/readiness")
    assert r.status_code == 200, r.text
    assert r.json()["ok"] is True
    return r.json()["readiness"]


# === connection =============================================================

def test_connection_round_trip(client, pod):
    assert client.get(f"{BASE}/connection").json() == {"ok": True, "connection": NOT_CONFIGURED}
    r = client.put(f"{BASE}/connection", json={"url": ORIGIN + "/"})
    assert (r.status_code, r.json()) == (200, {"ok": True, "connection": CONFIGURED})
    assert connection.load().pod.origin == ORIGIN
    assert client.get(f"{BASE}/connection").json() == {"ok": True, "connection": CONFIGURED}
    assert client.delete(f"{BASE}/connection").json() == {"ok": True, "connection": NOT_CONFIGURED}
    assert client.get(f"{BASE}/connection").json() == {"ok": True, "connection": NOT_CONFIGURED}
    assert pod.paths == []  # none of this contacts the pod


@pytest.mark.parametrize("content", [
    b"", b"{", b"\xff", b"[]", b"{}", b'{"url": 5}', b'{"url": null}', b"[" * 200_000,
    json.dumps({"url": "https://secretpod99-8188.proxy.runpod.net.evil.com"}).encode(),
    json.dumps({"url": "\ud800"}).encode(),
])
def test_a_bad_save_is_a_422_that_repeats_nothing_and_changes_nothing(connected, content):
    r = connected.put(f"{BASE}/connection", content=content)
    assert r.status_code == 422
    body = r.json()
    assert (body["ok"], body["kind"]) == (False, "validation") and body["error"]
    assert "secretpod99" not in r.text and "evil" not in r.text
    assert connection.load().pod.origin == ORIGIN


@pytest.mark.parametrize("method,kwargs", [("put", {"json": {"url": ORIGIN}}), ("delete", {})])
def test_another_origin_cannot_change_the_connection(connected, method, kwargs):
    settings_store.set_app_pref(PREF, "https://first111-8188.proxy.runpod.net")
    r = getattr(connected, method)(f"{BASE}/connection", headers={"Origin": "https://evil.example"}, **kwargs)
    assert r.status_code == 403
    assert settings_store.get_app_pref(PREF) == "https://first111-8188.proxy.runpod.net"


@pytest.mark.parametrize("path", ["workflows", "workflows/test-i2v/readiness"])
def test_nothing_is_asked_without_a_valid_connection(client, pod, path):
    r = client.get(f"{BASE}/{path}")
    assert (r.status_code, r.json()["kind"]) == (409, "not_configured")
    settings_store.set_app_pref(PREF, "https://evil.example/secret")
    r = client.get(f"{BASE}/{path}")
    assert (r.status_code, r.json()["kind"]) == (409, "invalid_connection")
    assert "evil" not in r.text
    assert pod.paths == []


def test_the_app_mounts_the_routes():
    from backend import main

    paths = main.app.openapi()["paths"]
    assert set(paths[f"{BASE}/connection"]) == {"get", "put", "delete"}
    assert f"{BASE}/workflows" in paths and f"{BASE}/workflows/{{workflow_id}}/readiness" in paths


# === discovery ==============================================================

def test_lists_metadata_only(connected):
    body = workflows(connected)
    assert set(body) == {"ok", "pod", "incomplete", "workflows", "skipped"}
    assert (body["ok"], body["pod"], body["incomplete"], body["skipped"]) == (True, POD_KEY, False, [])
    assert [w["id"] for w in body["workflows"]] == ["test-i2v"]
    assert set(body["workflows"][0]) == {"id", "version", "title", "inputs", "controls", "output_kind", "digest",
                                         "min_files", "loras"}
    assert body["workflows"][0]["digest"] == DIGEST and body["workflows"][0]["loras"] is None
    assert "class_type" not in json.dumps(body) and HOST not in json.dumps(body)


def test_ignores_unlabelled_files_and_skips_bad_ones_with_a_reason(connected, pod):
    pod.files = {
        "good.json": workflow(manifest()),
        "folder/café #1?.json": workflow(manifest(id="nested")),
        "plain.json": {"nodes": [], "extra": {}},
        "no-extra.json": {"nodes": []},
        "extra-null.json": {"extra": None},
        "list.json": [],
        "notes.txt": ok(b"hello"),
        "bad.json": workflow(manifest(schema=2)),
        "null.json": workflow(None),
        "text.json": ok(b"not json"),
        "deep.json": ok(b"[" * 200_000),
    }
    body = workflows(connected)
    assert sorted(w["id"] for w in body["workflows"]) == ["nested", "test-i2v"]
    reasons = {s["path"]: s["reason"] for s in body["skipped"]}
    assert set(reasons) == {"bad.json", "null.json", "text.json", "deep.json"}
    assert reasons["bad.json"] == "schema must be 1."
    assert "/userdata/workflows%2Ffolder%2Fcaf%C3%A9%20%231%3F.json" in pod.paths
    assert not any("notes" in p for p in pod.paths)


@pytest.mark.parametrize("error,incomplete", [
    (PodError("too_large"), False), (ok(b"not json"), False), (ok(b" " * (2 * 1024 * 1024 + 1)), False),
    (HttpResponse(500, b""), False), (HttpResponse(403, b""), False), (HttpResponse(404, b""), False),
    (PodError("timeout"), True), (PodError("unreachable"), True), (HttpResponse(302, b""), True),
    (HttpResponse(502, b""), True), (HttpResponse(503, b""), True), (HttpResponse(504, b""), True),
])
def test_one_unreadable_file_does_not_break_discovery(connected, pod, error, incomplete):
    pod.files["other.json"] = workflow(manifest(id="other"))
    pod.overrides["/userdata/workflows%2Fi2v.json"] = error
    body = workflows(connected)
    assert [w["id"] for w in body["workflows"]] == ["other"]
    assert [s["path"] for s in body["skipped"]] == ["i2v.json"] and body["skipped"][0]["reason"]
    assert body["incomplete"] is incomplete
    if not incomplete:  # it is about the file, not the connection
        assert "connect" not in body["skipped"][0]["reason"]
    # The unread file could have the same id, so nothing is ready.
    result = readiness(connected, "other")
    assert result["status"] == ("cannot_connect" if incomplete else "ready")
    assert result["digest"] == body["workflows"][0]["digest"]
    if incomplete:
        assert "read every workflow" in result["message"] and result["missing"] == []
        assert not any(p.startswith("/object_info/") for p in pod.paths)
    assert readiness(connected)["status"] == ("cannot_connect" if incomplete else "unavailable")


def test_http_errors_need_one_check_that_the_pod_still_answers(connected, pod):
    pod.files |= {f"{i}.json": HttpResponse(status, b"") for i, status in enumerate([403, 404, 500] * 10)}
    body = workflows(connected)
    assert [w["id"] for w in body["workflows"]] == ["test-i2v"]
    assert len(body["skipped"]) == 30 and body["incomplete"] is False
    assert pod.paths.count("/system_stats") == 2 and pod.paths[-1] == "/system_stats"  # at the start and the end


@pytest.mark.parametrize("stopped", [HttpResponse(404, b""), HttpResponse(403, b""), PodError("timeout"), ok({})])
def test_http_errors_of_a_pod_that_stopped_are_a_connection_problem(connected, pod, stopped):
    def answer(path):
        if path == LISTING:
            pod.overrides = {"/system_stats": stopped}
            return ok([f"{i}.json" for i in range(30)])
        return ok(STATS) if path == "/system_stats" else HttpResponse(404, b"")

    pod._answer = answer
    body = workflows(connected)
    assert (body["workflows"], body["incomplete"], len(body["skipped"])) == ([], True, 30)
    assert pod.paths.count("/system_stats") == 2
    pod.overrides = {}
    assert readiness(connected)["status"] == "cannot_connect"


def test_running_out_of_time_is_incomplete(pod):
    now = [0.0]

    def answer(path):
        if path.startswith("/userdata/"):
            now[0] += 100
        return real(path)

    real, pod._answer = pod._answer, answer
    pod.files |= {f"{i}.json": workflow(manifest(id=f"w{i}")) for i in range(30)}
    client = PodClient(a_pod(), pod, clock=lambda: now[0])
    found = discovery.discover(client)
    assert found.incomplete and len(found.workflows) < 31


ODD_PATHS = [
    "../settings.json", "a/../../x.json", "./x.json", "/etc/x.json", "a//x.json", "a\\x.json", "..\\x.json",
    "%2e%2e%2fx.json", "a%00.json", "a\x00.json", "a\nb.json", "\ud800.json", "x" * 2000 + ".json",
]


def test_odd_paths_are_skipped_and_never_requested(connected, pod):
    pod.listing = [*ODD_PATHS, 5, None, ["x.json"], {"path": "x.json"}, "i2v.json", "i2v.json"]
    body = workflows(connected)
    assert [w["id"] for w in body["workflows"]] == ["test-i2v"]
    assert [p for p in pod.paths if p.startswith("/userdata/")] == ["/userdata/workflows%2Fi2v.json"]
    assert len(body["skipped"]) == len(ODD_PATHS)
    for item in body["skipped"]:
        assert item["path"].isprintable() and len(item["path"]) <= 200


def test_two_files_with_one_id_are_both_skipped(connected, pod):
    pod.files = {"a.json": workflow(manifest()), "b.json": workflow(manifest(title="Other")),
                 "c.json": workflow(manifest(id="fine"))}
    body = workflows(connected)
    assert [w["id"] for w in body["workflows"]] == ["fine"]
    assert [s["path"] for s in body["skipped"]] == ["a.json", "b.json"]
    assert all("same id" in s["reason"] for s in body["skipped"])
    assert readiness(connected)["status"] == "unavailable"


def test_the_number_of_files_read_is_bounded(connected, pod):
    pod.files = {f"{i:04}.json": {"nodes": []} for i in range(450)}
    body = workflows(connected)
    assert sum(p.startswith("/userdata/") for p in pod.paths) == 200
    assert len(body["skipped"]) == 1 and "250 more" in body["skipped"][0]["reason"]
    assert body["incomplete"] is True
    result = readiness(connected, "nope")  # it may be in a file that was not read
    assert (result["status"], result["digest"]) == ("cannot_connect", None)
    for text in (body["skipped"][0]["reason"], result["message"]):
        assert "200" in text and "out of ComfyUI's workflows folder" in text

    pod.files["0000.json"] = workflow(manifest())
    result = readiness(connected)  # found, and still not ready
    assert (result["status"], result["digest"]) == ("cannot_connect", DIGEST)
    assert "out of ComfyUI's workflows folder" in result["message"]


def test_exactly_as_many_files_as_are_read_is_complete(connected, pod):
    pod.files = {f"{i:04}.json": {"nodes": []} for i in range(199)} | {"i2v.json": workflow(manifest())}
    body = workflows(connected)
    assert (body["incomplete"], body["skipped"]) == (False, [])
    assert readiness(connected)["status"] == "ready"


def test_which_files_are_read_does_not_depend_on_the_order_of_the_listing(connected, pod):
    names = [f"{i:04}.json" for i in range(450)]
    pod.files = dict.fromkeys(names, {"nodes": []}) | {"0007.json": workflow(manifest())}
    read = []
    for listing in (names, names[::-1], names[300:] + ["../x.json"] + names[:300]):
        pod.listing, pod.paths = listing, []
        assert [w["id"] for w in workflows(connected)["workflows"]] == ["test-i2v"]
        read.append(sorted(p for p in pod.paths if p.startswith("/userdata/")))
    assert read[0] == read[1] == read[2] and read[0][-1].endswith("0199.json")


def test_the_limit_is_shown_also_when_many_files_are_skipped(connected, pod):
    pod.files = {f"{i:04}.json": ok(b"not json") for i in range(250)}
    skipped = workflows(connected)["skipped"]
    assert len(skipped) == 50 and "50 more" in skipped[0]["reason"]


def test_listing_entries_past_the_limit_are_incomplete(connected, pod, monkeypatch):
    monkeypatch.setattr(discovery, "MAX_LISTED", 10)
    pod.listing = [*range(9), "i2v.json"]
    assert workflows(connected)["incomplete"] is False
    assert readiness(connected)["status"] == "ready"
    pod.paths, pod.listing = [], [*range(10), "i2v.json"]
    body = workflows(connected)
    assert (body["workflows"], body["incomplete"]) == ([], True)
    assert not any(p.startswith("/userdata/") for p in pod.paths)
    result = readiness(connected)
    assert result["status"] == "cannot_connect"
    for text in (body["skipped"][0]["reason"], result["message"]):
        assert "out of ComfyUI's workflows folder" in text


def test_the_size_of_one_file_is_bounded(connected, pod):
    limit = 2 * 1024 * 1024
    content = json.dumps(workflow(manifest())).encode()
    pod.files = {"i2v.json": ok(content + b" " * (limit - len(content)))}
    assert readiness(connected)["status"] == "ready"
    pod.files["big.json"] = ok(b" " * (limit + 1))
    body = workflows(connected)
    assert [w["id"] for w in body["workflows"]] == ["test-i2v"] and body["incomplete"] is False
    assert "2 MB" in body["skipped"][0]["reason"]
    assert pod.limits["/userdata/workflows%2Fi2v.json"] == limit
    assert pod.limits[LISTING] == pod.limits["/models/vae"] == limit
    assert pod.limits["/object_info/VAELoader"] == 8 * 1024 * 1024


def test_the_size_of_all_files_together_is_bounded(connected, pod, monkeypatch):
    size = 10_000
    content = json.dumps(workflow(manifest())).encode()
    pod.files = {f"{i:02}.json": ok(b"{}".ljust(size)) for i in range(50)} | {"00.json": ok(content.ljust(size))}
    monkeypatch.setattr(discovery, "MAX_TOTAL_BYTES", 50 * size)
    assert workflows(connected)["incomplete"] is False  # exactly the limit
    assert readiness(connected)["status"] == "ready"

    monkeypatch.setattr(discovery, "MAX_TOTAL_BYTES", 5 * size)
    pod.paths = []
    body = workflows(connected)
    assert body["incomplete"] is True
    assert len(body["skipped"]) == 45 and all("MB" in s["reason"] for s in body["skipped"])
    # After the limit nothing more is asked, except what other threads had started.
    assert sum(p.startswith("/userdata/") for p in pod.paths) <= 5 + discovery.PARALLEL_REQUESTS
    result = readiness(connected)
    assert result["status"] == "cannot_connect" and "out of ComfyUI's workflows folder" in result["message"]


def test_the_byte_budget_is_exact_across_threads():
    budget = discovery.ByteBudget(4000)

    def spend(_):
        try:
            budget.spend(1)
        except discovery.BudgetSpent:
            return 0
        return 1

    assert sum(discovery.in_parallel(spend, range(6000))) == 4000
    with pytest.raises(discovery.BudgetSpent):
        budget.spend(0)


def test_only_the_wanted_graph_is_kept(pod):
    pod.files = {f"{i}.json": workflow(manifest(id=f"w{i}")) for i in range(5)}
    pod.files |= {"a.json": workflow(manifest(id="twice")), "b.json": workflow(manifest(id="twice"))}

    def discover(*wanted):
        return discovery.discover(PodClient(a_pod(), pod), *wanted)

    assert discover().manifest is None and len(discover().workflows) == 5
    assert discover("w3").manifest.id == "w3"
    assert discover("twice").manifest is None


def test_no_workflows_folder_means_no_workflows_while_comfyui_answers(connected, pod):
    pod.overrides["/userdata?dir=workflows&recurse=true"] = HttpResponse(404, b"")
    assert workflows(connected) == {"ok": True, "pod": POD_KEY, "incomplete": False, "workflows": [],
                                    "skipped": []}
    assert readiness(connected)["status"] == "unavailable"


def test_a_stopped_pods_404_is_not_an_empty_pod(connected, pod):
    pod.stopped = True
    r = connected.get(f"{BASE}/workflows")
    assert (r.status_code, r.json()["kind"]) == (502, "unreachable")
    assert "Can't connect" in r.json()["error"]
    assert readiness(connected)["status"] == "cannot_connect"


def test_a_pod_that_stops_after_the_first_answer_is_not_an_empty_pod(connected, pod, monkeypatch):
    def answer_once(*args, **kwargs):
        reply = pod(*args, **kwargs)
        pod.stopped = True
        return reply

    monkeypatch.setattr(service, "transport", answer_once)
    assert connected.get(f"{BASE}/workflows").status_code == 502


@pytest.mark.parametrize("reply,status,kind", [
    (PodError("timeout"), 504, "timeout"),
    (PodError("unreachable"), 502, "unreachable"),
    (HttpResponse(302, b""), 502, "redirect"),
    (PodError("too_large"), 502, "too_large"),
    (ok(b"<html>"), 502, "malformed"),
    (ok({"files": []}), 502, "malformed"),
])
def test_a_bad_listing_is_a_readable_error(connected, pod, reply, status, kind):
    pod.overrides["/userdata?dir=workflows&recurse=true"] = reply
    r = connected.get(f"{BASE}/workflows")
    assert (r.status_code, r.json()["ok"], r.json()["kind"]) == (status, False, kind)
    assert readiness(connected)["status"] == "cannot_connect"


# === readiness ==============================================================

def test_ready(connected, pod):
    assert readiness(connected) == {"workflow_id": "test-i2v", "status": "ready", "missing": [], "message": None,
                                    "pod": POD_KEY, "digest": DIGEST, "loras": None, "loras_truncated": False}
    assert "/object_info/Power%20Lora%20Loader%20%28rgthree%29" in pod.paths


def test_reports_every_missing_node_and_model(connected, pod):
    pod.node_classes -= {"VHS_VideoCombine", "Power Lora Loader (rgthree)"}
    pod.models = {"loras": ["other.safetensors"]}  # ComfyUI answers 404 for the vae folder
    result = readiness(connected)
    assert result["status"] == "missing"
    assert result["missing"] == [
        {"kind": "node", "name": "Power Lora Loader (rgthree)", "where": None},
        {"kind": "node", "name": "VHS_VideoCombine", "where": None},
        {"kind": "model", "name": "video_vae.safetensors", "where": "vae"},
        {"kind": "model", "name": "turbo.safetensors", "where": "loras"},
    ]


@pytest.mark.parametrize("combo", [
    ["COMBO", {"options": RATIOS[:-1]}],
    [RATIOS[:-1], {"default": RATIOS[0]}],
    [RATIOS[:-1]],
])
def test_a_select_option_the_live_node_does_not_offer_is_missing(connected, pod, combo):
    pod.combo = combo
    result = readiness(connected)
    assert result["status"] == "missing"
    assert result["missing"] == [{"kind": "option", "name": RATIOS[-1], "where": "Aspect ratio"}]


@pytest.mark.parametrize("combo", [None, [], "COMBO", ["STRING", {}], ["COMBO"], ["COMBO", {"options": "x"}],
                                   ["COMBO", {"options": [1, {}]}], [[]]])
def test_a_live_node_without_a_readable_list_offers_nothing(connected, pod, combo):
    pod.combo = combo
    assert [m["name"] for m in readiness(connected)["missing"]] == RATIOS


def test_a_missing_select_node_is_reported_once(connected, pod):
    pod.node_classes.remove("ResolutionSelector")
    assert readiness(connected)["missing"] == [{"kind": "node", "name": "ResolutionSelector", "where": None}]


@pytest.mark.parametrize("path,reply", [
    ("/object_info/VAELoader", PodError("timeout")),
    ("/object_info/VAELoader", HttpResponse(404, b"")),
    ("/object_info/VAELoader", ok([])),
    ("/object_info/VAELoader", ok({"VAELoader": None})),
    ("/object_info/VAELoader", ok(b"<html>")),
    ("/models/vae", HttpResponse(500, b"")),
    ("/models/vae", ok({"video_vae.safetensors": 1})),
    ("/models/vae", PodError("too_large")),
    ("/system_stats", ok({})),
])
def test_an_unusable_reply_is_never_ready(connected, pod, path, reply):
    pod.overrides[path] = reply
    result = readiness(connected)
    assert (result["status"], result["missing"]) == ("cannot_connect", [])
    assert result["message"].startswith("Can't connect")


@pytest.mark.parametrize("workflow_id", ["nope", "TEST-I2V", "a b", "x" * 500])
def test_an_unknown_workflow_is_unavailable_and_never_another_one(connected, workflow_id):
    result = readiness(connected, workflow_id)
    assert (result["status"], result["workflow_id"]) == ("unavailable", workflow_id)
    assert result["missing"] == [] and result["message"]


def test_a_workflow_whose_file_could_not_be_reached_is_a_connection_problem(connected, pod):
    pod.overrides["/userdata/workflows%2Fi2v.json"] = PodError("timeout")
    assert readiness(connected)["status"] == "cannot_connect"


@pytest.fixture
def with_loras(connected, pod):
    pod.files = {"i2v.json": workflow(lora_manifest())}
    return connected


def test_the_list_shows_the_lora_limits(with_loras):
    assert workflows(with_loras)["workflows"][0]["loras"] == {
        "max": 3, "min": -2, "max_strength": 2, "step": 0.05, "default": 1}


def test_readiness_has_the_exact_live_lora_names_from_one_request(with_loras, pod):
    longest = "x" * 300
    pod.models["loras"] = ["b.safetensors", "sub/b.safetensors", "win\\c.safetensors", "A.safetensors", "a.safetensors",
                           "turbo.safetensors", "b.safetensors", longest, longest + "x", "a\nb", "\ud800", "",
                           f"{HOST}.safetensors", f"x/{POD_ID.upper()}.safetensors", "café \U0001f600.safetensors"]
    result = readiness(with_loras)
    assert result["status"] == "ready"  # the locked turbo model was found in the same reply
    assert result["loras"] == sorted(["b.safetensors", "sub/b.safetensors", "win\\c.safetensors", "A.safetensors",
                                      "a.safetensors", longest, "café \U0001f600.safetensors"])
    assert result["loras_truncated"] is False
    assert pod.paths.count("/models/loras") == 1


def test_a_locked_model_with_the_same_name_in_another_folder_hides_nothing(connected, pod):
    models = [{"folder": "vae", "name": "other.safetensors"}]
    pod.files = {"i2v.json": workflow(lora_manifest(models=models))}
    pod.models["vae"] = ["other.safetensors"]
    result = readiness(connected)  # nothing is listed in the loras folder, and it is still read
    assert (result["status"], result["loras"]) == ("ready", ["other.safetensors", "turbo.safetensors"])
    assert pod.paths.count("/models/loras") == 1


def test_a_missing_model_still_shows_the_loras(with_loras, pod):
    pod.models["loras"] = ["other.safetensors"]
    result = readiness(with_loras)
    assert (result["status"], result["loras"]) == ("missing", ["other.safetensors"])


@pytest.mark.parametrize("count,truncated", [(2000, False), (2001, True)])
def test_at_most_2000_loras_are_shown(with_loras, pod, count, truncated):
    names = [f"{i:05}.safetensors" for i in range(count)]
    pod.models["loras"] = ["turbo.safetensors", *names[::-1]]
    result = readiness(with_loras)
    assert (result["loras"], result["loras_truncated"]) == (names[:2000], truncated)


def test_no_loras_folder_is_an_empty_list_while_comfyui_answers(connected, pod):
    pod.files = {"i2v.json": workflow(lora_manifest(models=[]))}
    del pod.models["loras"]
    result = readiness(connected)
    assert (result["status"], result["loras"]) == ("ready", [])


@pytest.mark.parametrize("reply", [HttpResponse(500, b""), HttpResponse(403, b""), PodError("timeout"),
                                   PodError("too_large"), ok({}), ok([1]), ok(b"x"), HttpResponse(302, b"")])
def test_loras_that_cannot_be_read_are_a_failed_check_and_never_an_empty_list(connected, pod, reply):
    pod.files = {"i2v.json": workflow(lora_manifest(models=[]))}
    pod.overrides["/models/loras"] = reply
    result = readiness(connected)
    assert (result["status"], result["loras"], result["loras_truncated"]) == ("cannot_connect", None, False)


def test_a_workflow_without_lora_controls_shows_no_loras(connected, pod):
    assert readiness(connected)["loras"] is None
    pod.files = {"i2v.json": workflow(manifest(models=[]))}
    pod.paths = []
    assert readiness(connected)["loras"] is None and "/models/loras" not in pod.paths


def test_readiness_names_the_pod_and_the_manifest_whenever_it_was_found(connected, pod):
    pod.models["vae"] = []
    assert [readiness(connected)[k] for k in ("status", "pod", "digest")] == ["missing", POD_KEY, DIGEST]
    pod.overrides["/models/vae"] = PodError("timeout")
    assert [readiness(connected)[k] for k in ("status", "pod", "digest")] == ["cannot_connect", POD_KEY, DIGEST]
    assert [readiness(connected, "nope")[k] for k in ("status", "pod", "digest")] == ["unavailable", POD_KEY, None]
    pod.stopped = True
    assert [readiness(connected)[k] for k in ("status", "pod", "digest")] == ["cannot_connect", POD_KEY, None]


def test_the_list_and_readiness_give_the_same_digest_after_a_change(connected, pod):
    api = manifest()["api"]
    api["115"]["inputs"]["megapixels"] = 0.8
    pod.files = {"i2v.json": workflow(manifest(api=api))}
    [listed] = workflows(connected)["workflows"]
    assert listed["digest"] == readiness(connected)["digest"] != DIGEST


def test_each_check_asks_the_pod_again(connected, pod):
    assert readiness(connected)["status"] == "ready"
    pod.models["vae"] = []
    assert readiness(connected)["status"] == "missing"


# === the URL never leaves the backend =======================================

def test_the_url_is_in_no_reply_error_or_log(client, pod, caplog, capfd):
    caplog.set_level(logging.DEBUG)
    texts = [client.put(f"{BASE}/connection", json={"url": ORIGIN}).text,
             client.put(f"{BASE}/connection", json={"url": ORIGIN + "/x"}).text,
             client.get(f"{BASE}/connection").text]

    def check():
        texts.append(client.get(f"{BASE}/workflows").text)
        texts.append(client.get(f"{BASE}/workflows/test-i2v/readiness").text)

    check()
    # The pod puts its own address in everything it names.
    api = manifest()["api"]
    api["1"] = {"class_type": f"Node {HOST.upper()}", "inputs": {}}
    pod.files = {
        "i2v.json": workflow(manifest(api=api, models=[{"folder": "vae", "name": ORIGIN}])),
        f"{HOST}.json": ok(b"not json"),
        f"{POD_ID}.json": workflow(manifest(id="bad", schema=2)),
        "title.json": workflow(manifest(id="title", title=f"See {ORIGIN}")),
        "id.json": workflow(manifest(id=POD_ID)),
    }
    check()
    for error in ("timeout", "unreachable", "redirect", "too_large", "malformed"):
        pod.overrides["/system_stats"] = PodError(error)
        check()
    pod.overrides["/system_stats"] = ok(ORIGIN.encode())
    check()
    texts.append(client.delete(f"{BASE}/connection").text)

    out, err = capfd.readouterr()
    # The test client's own request log names http://testserver, never the pod.
    for text in [*texts, caplog.text, out, err]:
        assert POD_ID not in text.lower()
        assert "proxy.runpod.net" not in text.replace("<port>.proxy.runpod.net", "")
        assert SECRET.hex()[:16] not in text and repr(SECRET)[2:-1] not in text
        assert not [n for n in unkeyed_names() if n in text]


@pytest.mark.parametrize("location", BAD_LOCATIONS)
def test_a_malformed_redirect_is_a_readable_error_without_an_address(connected, monkeypatch, location, caplog, capfd):
    caplog.set_level(logging.DEBUG)
    with redirect_server(302, location) as (base, seen):
        monkeypatch.setattr(service, "transport", LoopbackTransport(base))
        listed = connected.get(f"{BASE}/workflows")
        checked = connected.get(f"{BASE}/workflows/test-i2v/readiness")
        started = connected.post(f"{BASE}/runs", json={"workflow_id": "test-i2v"})
    assert (listed.status_code, listed.json()["kind"]) == (502, "redirect")
    assert checked.json()["readiness"]["status"] == "cannot_connect"
    assert (started.status_code, started.json()["kind"]) == (409, "not_ready")
    assert seen == ["/system_stats"] * 3
    for text in (listed.text, checked.text, started.text, caplog.text, *capfd.readouterr()):
        assert SECRET_HOST not in text and POD_ID not in text


def test_a_workflow_that_names_the_pod_is_skipped_rather_than_changed(connected, pod):
    pod.files["title.json"] = workflow(manifest(id="title", title=f"See {HOST}"))
    body = workflows(connected)
    assert [w["id"] for w in body["workflows"]] == ["test-i2v"]
    assert [s["path"] for s in body["skipped"]] == ["title.json"]


def test_an_unexpected_transport_error_is_a_readable_error(connected, pod):
    pod.overrides["/system_stats"] = OSError(f"failed {ORIGIN}")
    r = connected.get(f"{BASE}/workflows")
    assert (r.status_code, r.json()["kind"]) == (502, "unreachable")
    assert readiness(connected)["status"] == "cannot_connect"


# === event loop =============================================================

def test_waiting_for_the_pod_does_not_block_other_requests(pod, monkeypatch):
    connection.save(ORIGIN)
    waiting, release = threading.Event(), threading.Event()

    def slow(*args, **_kwargs):
        waiting.set()
        assert release.wait(5)
        return ok(STATS) if args[1].endswith("/system_stats") else ok([])

    monkeypatch.setattr(service, "transport", slow)
    app = FastAPI()
    app.include_router(routes.router)

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as http:
            first = asyncio.create_task(http.get(f"{BASE}/workflows"))
            try:
                assert await asyncio.to_thread(waiting.wait, 5)
                second = await asyncio.wait_for(http.get(f"{BASE}/connection"), 2)
                assert second.status_code == 200 and not first.done()
            finally:
                release.set()
            assert (await first).status_code == 200

    asyncio.run(scenario())
