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
from remote_comfyui_fakes import HOST, ORIGIN, POD_ID, RATIOS, STATS, FakePod, manifest, ok, workflow

from backend import origin_guard, settings_store
from backend.remote_comfyui import connection, routes, service
from backend.remote_comfyui.client import HttpResponse, PodError

BASE = "/api/remote-comfyui"
PREF = settings_store.REMOTE_COMFYUI_CONNECTION_PREF
NOT_CONFIGURED = {"status": "not_configured", "configured": False, "label": None}
CONFIGURED = {"status": "configured", "configured": True, "label": "RunPod …56gh, port 8188"}


@pytest.fixture
def pod(tmp_path, monkeypatch):
    monkeypatch.setattr(settings_store, "DB_PATH", tmp_path / "settings.db")
    settings_store.init_db()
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
    assert settings_store.get_app_pref(PREF) == ORIGIN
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
    assert settings_store.get_app_pref(PREF) == ORIGIN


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
    assert body["ok"] is True and body["skipped"] == []
    assert [w["id"] for w in body["workflows"]] == ["test-i2v"]
    assert set(body["workflows"][0]) == {"id", "version", "title", "inputs", "controls", "output_kind"}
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


@pytest.mark.parametrize("error", [PodError("too_large"), PodError("timeout"), HttpResponse(500, b""),
                                   HttpResponse(404, b""), HttpResponse(302, b"")])
def test_one_unreadable_file_does_not_break_discovery(connected, pod, error):
    pod.files["other.json"] = workflow(manifest(id="other"))
    pod.overrides["/userdata/workflows%2Fi2v.json"] = error
    body = workflows(connected)
    assert [w["id"] for w in body["workflows"]] == ["other"]
    assert [s["path"] for s in body["skipped"]] == ["i2v.json"] and body["skipped"][0]["reason"]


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
    assert readiness(connected, "nope")["status"] == "unavailable"  # not a connection problem


def test_no_workflows_folder_means_no_workflows_while_comfyui_answers(connected, pod):
    pod.overrides["/userdata?dir=workflows&recurse=true"] = HttpResponse(404, b"")
    assert workflows(connected) == {"ok": True, "workflows": [], "skipped": []}
    assert readiness(connected)["status"] == "unavailable"


def test_a_stopped_pods_404_is_not_an_empty_pod(connected, pod):
    pod.stopped = True
    r = connected.get(f"{BASE}/workflows")
    assert (r.status_code, r.json()["kind"]) == (502, "unreachable")
    assert "Can't connect" in r.json()["error"]
    assert readiness(connected)["status"] == "cannot_connect"


def test_a_pod_that_stops_after_the_first_answer_is_not_an_empty_pod(connected, pod, monkeypatch):
    def answer_once(*args):
        reply = pod(*args)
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
    assert readiness(connected) == {"workflow_id": "test-i2v", "status": "ready", "missing": [], "message": None}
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

    def slow(*args):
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
