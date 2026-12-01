"""Remote ComfyUI runs end to end: submit, follow, cancel, save and resume.

Only the HTTP and socket transports are fake. Their hooks run on the worker's
thread, so each race happens at an exact point, and time passes only when the
worker waits."""
from __future__ import annotations

import ast
import json
import logging
import threading
import time
import uuid
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from remote_comfyui_fakes import (
    HOST,
    MAX_SEED,
    ORIGIN,
    POD_ID,
    RATIOS,
    FakeComfy,
    FakeStream,
    FakeTime,
    manifest,
    ok,
    workflow,
)

from backend import db, job_routes, job_store, output_folder, settings_store
from backend.byok import service as byok_service
from backend.remote_comfyui import PROVIDER, connection, routes, service
from backend.remote_comfyui.client import HttpResponse, PodError
from backend.remote_comfyui.live import SocketClosed, SocketIdle

RUNS = "/api/remote-comfyui/runs"
WAIT = 20
OTHER_ORIGIN = "https://otherpod999999-8188.proxy.runpod.net"
OTHER_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7"


class FakeSocket:
    def __init__(self, clock, script=()):
        self.clock, self.script, self.closed = clock, list(script), False

    def recv(self, timeout):
        if self.script:
            item = self.script.pop(0)
            if callable(item):
                item = item()
            if isinstance(item, Exception):
                raise item
            if item is not None:
                return item
        self.clock.sleep(timeout)
        raise SocketIdle

    def close(self):
        self.closed = True


class Env:
    def __init__(self, client, pod, clock):
        self.client, self.pod, self.clock = client, pod, clock
        self.urls = []      # every socket address that was opened
        self.sockets = []   # what each opening gives: a FakeSocket or an error
        self.events = []    # (time, snapshot) for every change of a job

    @property
    def store(self):
        return job_store.get_store()

    def open_socket(self, url):
        self.urls.append(url)
        found = self.sockets.pop(0) if self.sockets else FakeSocket(self.clock)
        if isinstance(found, Exception):
            raise found
        return found

    def payload(self, **changes):
        return {
            "workflow_id": "test-i2v",
            "inputs": {"prompt": "A café at night", "image": "/outputs/in/photo.PNG"},
            "settings": {"aspect_ratio": RATIOS[6], "duration": 7, "seed": 42},
            **changes,
        }

    def post(self, **changes):
        return self.client.post(RUNS, json=self.payload(**changes))

    def run(self, **changes):
        r = self.post(**changes)
        assert r.status_code == 200, r.text
        return self.wait(r.json()["job"]["job_id"])

    def wait(self, job_id):
        service.wait_for_job(job_id, WAIT)
        job = self.store.get_job(job_id)
        assert job["status"] in job_store.TERMINAL_STATUSES, job
        return job

    def cancel(self):
        """What the block's Cancel does, for the one active job."""
        [job] = [j for j in self.store.list_jobs() if j["status"] in job_store.ACTIVE_STATUSES]
        return self.client.post(f"/api/jobs/{job['job_id']}/cancel").json()["job"]

    def messages(self):
        out = []
        for _, job in self.events:
            if not out or out[-1] != job["message"]:
                out.append(job["message"])
        return out

    def saved(self):
        folder = output_folder.current() / "remote_comfyui"
        return sorted(p.name for p in folder.iterdir()) if folder.is_dir() else []

    def stored(self, *, submitted, **changes):
        """A job a previous Studio process left active."""
        request = {
            "workflow_id": "test-i2v", "workflow_version": 1, "workflow_title": "T",
            "inputs": {}, "settings": {}, "client_request_id": None, "client_id": uuid.uuid4().hex,
            "pod_fingerprint": connection.parse_origin(ORIGIN).fingerprint,
            "output": {"node": "119", "kind": "video"}, "stages": {"153": "Sampling"},
        }
        request.update(changes.pop("request", {}))
        remote = changes.pop("remote_job_id", str(uuid.uuid4()))
        job = self.store.create_job(source="pipeline", provider=PROVIDER, model="test-i2v", request=request,
                                    remote_job_id=remote)
        return self.store.update_job(job["job_id"], status="RUNNING",
                                     remote_status="submitted" if submitted else "sending")


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(settings_store, "DB_PATH", tmp_path / "app.db")
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "app.db")
    settings_store.init_db()
    clock = FakeTime()
    clock.now = time.time()
    pod = FakeComfy()
    app = FastAPI()
    app.include_router(routes.router)
    app.include_router(job_routes.router)
    env = Env(TestClient(app), pod, clock)
    for name, value in (("transport", pod), ("open_socket", env.open_socket), ("sleep", clock.sleep),
                        ("monotonic", clock), ("clock", clock)):
        monkeypatch.setattr(service, name, value)
    connection.save(ORIGIN)
    photo = output_folder.current() / "in" / "photo.PNG"
    photo.parent.mkdir(parents=True)
    photo.write_bytes(b"photo-bytes")
    unsubscribe = env.store.subscribe_callback(lambda e: env.events.append((clock.now, e["job"])))
    yield env
    unsubscribe()
    service.shutdown()
    byok_service.shutdown()


def finish_after(env, lookups=3, **kwargs):
    """The pod starts the job at the second lookup and finishes it later."""
    count = {"n": 0}

    def on_lookup():
        count["n"] += 1
        if count["n"] == 2 and env.pod.pending:
            env.pod.start()
        if count["n"] == lookups and (env.pod.running or env.pod.pending):
            env.pod.finish(**kwargs)

    env.pod.on_lookup = on_lookup


# === a whole run ============================================================

def test_a_run_from_submit_to_the_saved_video(env):
    finish_after(env)
    job = env.run()

    assert (job["status"], job["error"], job["message"], job["progress"]) == ("COMPLETED", None, "Done", None)
    assert (job["provider"], job["source"], job["model"], job["cost"]) == (PROVIDER, "pipeline", "test-i2v", None)
    [out] = job["outputs"]
    assert out == {"kind": "video", "url": out["local_url"], "local_url": out["local_url"]}
    assert output_folder.locate(out["local_url"]).read_bytes() == b"video-bytes"
    assert env.saved() == [f"{job['job_id']}_1.mp4"]

    [(name, content)] = env.pod.uploads
    assert content == b"photo-bytes" and name.startswith("blockflow_") and name.endswith(".png")
    [sent] = env.pod.prompts
    assert str(uuid.UUID(sent["prompt_id"])) == sent["prompt_id"] == job["remote_job_id"]
    expected = manifest()["api"]
    expected["173"]["inputs"]["value"] = "A café at night"
    expected["182"]["inputs"]["image"] = name
    expected["115"]["inputs"]["aspect_ratio"] = RATIOS[6]
    expected["132"]["inputs"]["value"] = 7
    expected["154"]["inputs"]["noise_seed"] = 42
    assert sent["prompt"] == expected  # the declared inputs and nothing else
    assert env.urls == [f"wss://{HOST}/ws?clientId={sent['client_id']}"]


def test_the_job_record_has_what_artifacts_needs_and_no_graph(env):
    finish_after(env)
    request = env.run(client_request_id="click-1")["request"]
    assert request["workflow_id"] == "test-i2v" and request["workflow_version"] == 1
    assert request["workflow_title"] == "Test Image to Video"
    assert request["inputs"] == env.payload()["inputs"]
    assert request["settings"] == {"aspect_ratio": RATIOS[6], "duration": 7, "seed": 42}
    assert request["client_request_id"] == "click-1"
    assert request["pod_fingerprint"] == connection.parse_origin(ORIGIN).fingerprint
    assert request["output"] == {"node": "119", "kind": "video"}
    assert request["stages"] == manifest()["stages"]
    assert "class_type" not in json.dumps(request)


@pytest.mark.parametrize("seed", [{"seed": None}, {}])
def test_a_random_seed_is_drawn_in_range_sent_and_recorded(env, monkeypatch, seed):
    asked = []

    def choose(low, high):
        asked.append((low, high))
        return high

    monkeypatch.setattr(service, "choose_seed", choose)
    finish_after(env)
    job = env.run(settings={"aspect_ratio": RATIOS[0], "duration": 1, **seed})
    assert asked == [(0, MAX_SEED)]
    assert job["request"]["settings"]["seed"] == MAX_SEED
    assert env.pod.prompts[0]["prompt"]["154"]["inputs"]["noise_seed"] == MAX_SEED


def test_the_real_random_seed_stays_in_range():
    assert {service.choose_seed(3, 5) for _ in range(200)} == {3, 4, 5}


def test_the_id_is_saved_before_the_one_post(env):
    seen = []

    def on_prompt(doc):
        [job] = env.store.list_jobs()
        seen.append((job["remote_job_id"], job["remote_status"], job["status"]))
        env.pod.accept(doc["prompt_id"])
        return ok({"prompt_id": doc["prompt_id"]})

    env.pod.on_prompt = on_prompt
    finish_after(env)
    job = env.run()
    assert seen == [(job["remote_job_id"], "sending", "RUNNING")]
    assert len(env.pod.prompts) == 1


def test_each_run_has_its_own_ids_and_upload(env):
    finish_after(env)
    first = env.run()
    finish_after(env)
    second = env.run()
    assert first["remote_job_id"] != second["remote_job_id"]
    assert len({p["client_id"] for p in env.pod.prompts}) == 2
    assert len({name for name, _ in env.pod.uploads}) == 2


def test_several_outputs_are_all_saved(env):
    files = [{"filename": f"v{i}.mp4", "subfolder": "", "type": "output"} for i in (1, 2)]
    finish_after(env, outputs={"119": {"gifs": files}})
    job = env.run()
    assert env.saved() == [f"{job['job_id']}_{i}.mp4" for i in (1, 2)]
    assert [o["kind"] for o in job["outputs"]] == ["video", "video"]
    assert [v["filename"] for v in env.pod.views] == ["v1.mp4", "v2.mp4"]


# === what is refused before a job exists ====================================

def refused(env, status, kind, r):
    assert (r.status_code, r.json()["ok"], r.json()["kind"]) == (status, False, kind), r.text
    assert r.json()["error"]
    assert env.store.list_jobs() == []
    assert env.pod.prompts == [] and env.pod.uploads == [] and env.urls == []
    return r.json()


def test_no_connection_or_an_invalid_one(env):
    connection.clear()
    refused(env, 409, "not_configured", env.post())
    settings_store.set_app_pref(settings_store.REMOTE_COMFYUI_CONNECTION_PREF, "https://evil.example")
    refused(env, 409, "invalid_connection", env.post())
    assert env.pod.paths == []


@pytest.mark.parametrize("change,status", [
    (lambda pod: pod.models.update(vae=[]), "missing"),
    (lambda pod: setattr(pod, "stopped", True), "cannot_connect"),
    (lambda pod: pod.files.clear(), "unavailable"),
])
def test_not_ready_says_why_with_the_whole_readiness(env, change, status):
    change(env.pod)
    body = refused(env, 409, "not_ready", env.post())
    assert (body["readiness"]["status"], body["readiness"]["workflow_id"]) == (status, "test-i2v")


@pytest.mark.parametrize("change,fields", [
    ({"settings": {"aspect_ratio": RATIOS[0], "duration": 16}}, ["settings.duration"]),
    ({"settings": {"aspect_ratio": "5:4", "duration": True, "seed": 2**53}},
     ["settings.aspect_ratio", "settings.duration", "settings.seed"]),
    ({"settings": {}}, ["settings.aspect_ratio", "settings.duration"]),
    ({"settings": {"aspect_ratio": RATIOS[0], "duration": 5, "megapixels": 2}}, ["settings.megapixels"]),
    ({"settings": []}, ["settings"]),
    ({"inputs": None}, ["inputs"]),
    ({"inputs": {"prompt": " ", "image": "/outputs/in/photo.PNG"}}, ["inputs.prompt"]),
    ({"inputs": {"prompt": "x"}}, ["inputs.image"]),
    ({"inputs": {"prompt": "x", "image": []}}, ["inputs.image"]),
    ({"inputs": {"prompt": "x", "image": ["/outputs/in/photo.PNG"] * 2}}, ["inputs.image"]),
    ({"inputs": {"prompt": "x", "image": {"local": "/outputs/in/photo.PNG"}}}, ["inputs.image"]),
])
def test_a_bad_value_names_its_field(env, change, fields):
    body = refused(env, 422, "validation", env.post(**change))
    assert [i["field"] for i in body["issues"]] == fields
    assert all(i["severity"] == "error" and i["message"] and i["code"] for i in body["issues"])


@pytest.mark.parametrize("value", [
    "https://cdn.example/photo.png", "file:///etc/passwd", "/etc/passwd", "/outputs/../../secret.png",
    "/outputs/%2e%2e/%2e%2e/secret.png", "/outputs/in/gone.png", "/outputs/in", "/outputs/in/notes.txt",
    "/outputs/in/link.png", "a\x00b.png", "data:image/png;base64,AAAA",
])
def test_only_a_media_file_studio_may_read_is_accepted(env, tmp_path, value):
    folder = output_folder.current() / "in"
    (folder / "notes.txt").write_text("x")
    (tmp_path / "secret.png").write_bytes(b"secret")
    (folder / "link.png").symlink_to(tmp_path / "secret.png")
    body = refused(env, 422, "validation", env.post(inputs={"prompt": "x", "image": value}))
    assert [i["field"] for i in body["issues"]] == ["inputs.image"]


def test_one_reference_in_a_list_is_accepted(env):
    finish_after(env)
    job = env.run(inputs={"prompt": "x", "image": ["/outputs/in/photo.PNG"]})
    assert job["status"] == "COMPLETED" and job["request"]["inputs"]["image"] == "/outputs/in/photo.PNG"


@pytest.mark.parametrize("content", [
    b"", b"{", b"[]", b"5", b"\xff", b"[" * 200_000, b"{}", b'{"workflow_id": 5}', b'{"workflow_id": "../x"}',
    b'{"workflow_id": "test-i2v", "client_request_id": ""}',
    b'{"workflow_id": "test-i2v", "client_request_id": 5}',
    b'{"workflow_id": "test-i2v", "inputs": {"prompt": "\\ud800"}}',
    b'{"workflow_id": "test-i2v", "settings": {"\\ud800": 1}}',
    b'{"workflow_id": "test-i2v", "settings": {"duration": NaN}}',
    json.dumps({"workflow_id": "test-i2v", "client_request_id": "x" * 201}).encode(),
])
def test_a_malformed_request_never_reaches_the_pod(env, content):
    body = refused(env, 422, "validation", env.client.post(RUNS, content=content))
    assert body["issues"] and env.pod.paths == []


def test_the_same_click_gives_the_same_job(env):
    entered, release = threading.Event(), threading.Event()

    def on_upload():
        entered.set()
        assert release.wait(WAIT)

    env.pod.on_upload = on_upload
    finish_after(env)
    first = env.post(client_request_id="click-1").json()["job"]
    try:
        assert entered.wait(WAIT)
        again = env.post(client_request_id="click-1")
        assert again.status_code == 200 and again.json()["job"]["job_id"] == first["job_id"]
        env.pod.files["b.json"] = workflow(manifest(id="other"))
        other = env.post(client_request_id="click-1", workflow_id="other")
        assert (other.status_code, other.json()["kind"]) == (409, "conflict")
    finally:
        release.set()
    env.wait(first["job_id"])
    assert len(env.store.list_jobs()) == 1 and len(env.pod.prompts) == 1


# === problems before the job is queued ======================================

def test_a_failed_upload_sends_nothing(env):
    env.pod.overrides["POST /upload/image"] = PodError("unreachable")
    job = env.run()
    assert (job["status"], job["error"]["kind"]) == ("FAILED", "network")
    assert env.pod.prompts == [] and job["remote_job_id"] is None


def test_a_file_that_disappears_before_the_upload(env, monkeypatch):
    start = service._start
    monkeypatch.setattr(service, "_start", lambda *a: (
        (output_folder.current() / "in" / "photo.PNG").unlink(), start(*a)))
    job = env.run()
    assert (job["status"], job["error"]["kind"]) == ("FAILED", "validation")
    assert env.pod.prompts == [] and env.pod.uploads == []


def test_a_refused_graph_names_our_labels_and_nothing_from_the_reply(env):
    env.pod.overrides["POST /prompt"] = HttpResponse(400, json.dumps({
        "error": {"type": "x", "message": "boom " + ORIGIN}, "node_errors": {"153": {}, "121": {}, "evil<b>": {}},
    }).encode())
    job = env.run()
    assert (job["status"], job["error"]["kind"]) == ("FAILED", "validation")
    assert "Sampling" in job["message"] and "VAELoader" in job["message"]
    assert "boom" not in job["message"] and "evil" not in job["message"]
    assert env.pod.paths.count("POST /prompt") == 1


# === an unclear submit ======================================================

UNCLEAR = [PodError("timeout"), PodError("unreachable"), HttpResponse(502, b"<html>"), ok({}), ok(b"x")]


@pytest.mark.parametrize("reply", UNCLEAR)
def test_a_lost_reply_is_settled_by_looking_the_id_up(env, reply):
    def on_prompt(doc):
        env.pod.accept(doc["prompt_id"])
        if isinstance(reply, Exception):
            raise reply
        return reply

    env.pod.on_prompt = on_prompt
    finish_after(env, lookups=4)
    job = env.run()
    assert job["status"] == "COMPLETED" and len(env.pod.prompts) == 1


def test_a_lost_reply_for_a_job_that_already_finished(env):
    def on_prompt(doc):
        env.pod.accept(doc["prompt_id"])
        env.pod.finish()
        raise PodError("timeout")

    env.pod.on_prompt = on_prompt
    assert env.run()["status"] == "COMPLETED"


def test_a_prompt_that_shows_up_late_is_still_followed(env):
    sent = []
    env.pod.on_prompt = lambda doc: sent.append(doc["prompt_id"]) or ok({})
    count = {"n": 0}

    def on_lookup():
        count["n"] += 1
        if count["n"] == 20:  # ComfyUI was still checking the graph
            env.pod.accept(sent[0])
        if count["n"] == 23:
            env.pod.finish()

    env.pod.on_lookup = on_lookup
    job = env.run()
    assert job["status"] == "COMPLETED" and len(env.pod.prompts) == 1


def test_an_id_that_is_nowhere_fails_and_is_never_sent_again(env):
    env.pod.on_prompt = lambda doc: ok({})
    job = env.run()
    assert (job["status"], job["error"]["kind"]) == ("FAILED", "network")
    assert "may still have run" in job["message"]
    assert len(env.pod.prompts) == 1
    assert env.pod.paths.count("/queue") == service.CONFIRM_CHECKS
    assert env.pod.prompt_timeout >= 45


def test_a_pod_that_never_answers_after_the_submit_ends_the_job(env):
    def on_prompt(doc):
        env.pod.stopped = True
        raise PodError("timeout")

    env.pod.on_prompt = on_prompt
    started = env.clock.now
    job = env.run()
    assert job["status"] == "FAILED" and "may still" in job["message"]
    assert service.CONTACT_GRACE_S <= env.clock.now - started <= service.CONTACT_GRACE_S + 60
    assert len(env.pod.prompts) == 1


@pytest.mark.parametrize("stops", [True, False])
def test_another_id_is_cancelled_alone_and_the_job_fails(env, stops):
    def on_prompt(doc):
        env.pod.pending += ["someone-else", OTHER_ID]
        return ok({"prompt_id": OTHER_ID})

    env.pod.on_prompt = on_prompt
    env.pod.ignores_cancel = not stops
    job = env.run()
    assert job["status"] == "FAILED" and "different job id" in job["message"]
    assert ("may still be running" in job["message"]) is (not stops)
    assert env.pod.pending == (["someone-else"] if stops else ["someone-else", OTHER_ID])
    assert {p for p, _ in env.pod.posts if p != "/prompt"} == {f"/api/jobs/{OTHER_ID}/cancel"}


def test_another_id_that_is_not_safe_is_never_used(env):
    env.pod.on_prompt = lambda doc: ok({"prompt_id": "../../interrupt"})
    job = env.run()
    assert job["status"] == "FAILED" and "may still be running" in job["message"]
    assert [p for p, _ in env.pod.posts] == ["/prompt"]


# === following ==============================================================

def progress(env, node, value=0, total=1):
    return json.dumps({"type": "progress_state", "data": {
        "prompt_id": env.pod.prompts[-1]["prompt_id"],
        "nodes": {node: {"value": value, "max": total, "state": "running"}}}})


def test_live_progress_has_the_stage_its_count_and_this_steps_fraction(env):
    def end():
        env.pod.finish()
        return json.dumps({"type": "execution_success", "data": {"prompt_id": env.pod.prompts[-1]["prompt_id"]}})

    env.sockets = [FakeSocket(env.clock, [
        b"preview", "junk",
        *[(lambda v=v: progress(env, "153", v, 8)) for v in range(1, 9)],
        lambda: progress(env, "119"),
        end,
    ])]
    job = env.run()
    assert job["status"] == "COMPLETED"
    shown = [(j["message"], j["progress"]) for _, j in env.events]
    assert ("Sampling 8/8", 1.0) in shown and ("Saving video", None) in shown
    assert shown.index(("Sampling 8/8", 1.0)) < shown.index(("Saving video", None))
    assert shown[-1] == ("Done", None)
    assert "Downloading video" in env.messages()
    assert not any("%" in (m or "") for m in env.messages())

    times = [at for at, j in env.events if j["message"].startswith(("Sampling", "Saving", "Downloading"))]
    assert all(b - a >= 0.499 for a, b in zip(times, times[1:], strict=False))


def test_queue_upload_and_send_have_messages(env):
    finish_after(env, lookups=4)
    env.run()
    messages = env.messages()
    for text in ("Queued", "Uploading image", "Sending to ComfyUI", "Queued in ComfyUI", "Running in ComfyUI",
                 "Downloading video", "Done"):
        assert text in messages, messages


def test_a_dropped_socket_reconnects_with_the_same_client_and_keeps_going(env):
    env.sockets = [
        FakeSocket(env.clock, [lambda: progress(env, "153", 2, 8), SocketClosed()]),
        SocketClosed(), SocketClosed(),
        FakeSocket(env.clock, [lambda: progress(env, "153", 1, 8) and progress(env, "153", 6, 8)]),
    ]
    finish_after(env, lookups=20)
    job = env.run()
    assert job["status"] == "COMPLETED" and "Sampling 6/8" in env.messages()
    assert len(env.urls) == 4 and len(set(env.urls)) == 1
    assert len(env.pod.prompts) == 1


def test_a_socket_that_never_opens_never_fails_the_job_and_backs_off(env):
    env.sockets = [SocketClosed() for _ in range(5000)]
    started = env.clock.now
    finish_after(env, lookups=100)
    job = env.run()
    assert job["status"] == "COMPLETED"
    waited = env.clock.now - started
    assert 2 < len(env.urls) < waited / 10 + 10  # not a tight loop


def test_a_job_that_finishes_while_the_socket_is_down_is_found_by_polling(env):
    def drop():
        env.pod.finish()
        return SocketClosed()

    env.sockets = [FakeSocket(env.clock, [drop])] + [SocketClosed() for _ in range(50)]
    assert env.run()["status"] == "COMPLETED"


def test_every_socket_is_closed(env):
    sockets = [FakeSocket(env.clock, [SocketClosed()]), FakeSocket(env.clock)]
    env.sockets = list(sockets)
    finish_after(env, lookups=6)
    env.run()
    assert all(s.closed for s in sockets)


def outage(env, seconds):
    """From the second lookup on, the pod does not answer for ``seconds``."""
    state = {"n": 0, "until": None}

    def on_lookup():
        state["n"] += 1
        if state["n"] == 2:
            env.pod.start()
            state["until"] = env.clock.now + seconds
        if state["until"] is not None and env.clock.now < state["until"]:
            raise PodError("unreachable")
        if state["n"] > 2 and (env.pod.running or env.pod.pending):
            env.pod.finish()

    env.pod.on_lookup = on_lookup


def test_a_short_outage_does_not_fail_the_job(env):
    outage(env, service.CONTACT_GRACE_S - 30)
    assert env.run()["status"] == "COMPLETED"


def test_a_long_outage_fails_it_and_says_the_pod_may_still_be_running_it(env):
    outage(env, service.CONTACT_GRACE_S + 60)
    job = env.run()
    assert (job["status"], job["error"]["kind"]) == ("FAILED", "network")
    assert "may still be running" in job["message"]
    assert len(env.pod.prompts) == 1


def vanish(env, times):
    """The job is in neither list for ``times`` lookups, then is back."""
    state = {"n": 0}

    def on_lookup():
        state["n"] += 1
        [prompt] = env.pod.prompts
        if state["n"] == 2:
            env.pod.pending.clear()
        if state["n"] == 2 + times:
            env.pod.running.append(prompt["prompt_id"])
            env.pod.finish()

    env.pod.on_lookup = on_lookup


def test_a_job_missing_for_a_moment_is_still_followed(env):
    vanish(env, service.ABSENT_CHECKS - 1)
    assert env.run()["status"] == "COMPLETED"


def test_a_job_comfyui_lost_fails_clearly_and_is_not_sent_again(env):
    vanish(env, 10_000)
    job = env.run()
    assert (job["status"], job["error"]["kind"]) == ("FAILED", "provider_failure")
    assert "no longer has this job" in job["message"] and "not sent again" in job["message"]
    assert len(env.pod.prompts) == 1


def test_an_outage_is_never_counted_as_a_missing_job(env):
    state = {"n": 0}

    def on_lookup():
        state["n"] += 1
        if 2 <= state["n"] < 20:
            env.pod.overrides["/queue"] = HttpResponse(404, b"")  # the proxy of a stopped pod
        elif state["n"] == 20:
            env.pod.overrides.clear()
            env.pod.finish()

    env.pod.on_lookup = on_lookup
    assert env.run()["status"] == "COMPLETED"


def test_the_time_limit_stops_only_our_job(env):
    env.pod.pending.append("someone-else")
    job = env.run()
    assert (job["status"], job["error"]["kind"]) == ("TIMED_OUT", "timeout")
    assert "60 minutes" in job["message"] and "may still be running" in job["message"]
    assert env.pod.pending == ["someone-else"]
    assert service.JOB_TIMEOUT_S == 60 * 60


@pytest.mark.parametrize("messages,text", [
    ([["execution_interrupted", {"node_id": "153"}]], "stopped in ComfyUI"),
    ([["execution_error", {"node_id": "153", "exception_type": "ValueError", "exception_message": ORIGIN}]],
     'error during "Sampling"'),
    ([["execution_error", {"node_id": "<b>", "exception_type": "x"}]], "stopped with an error."),
    ([["execution_error", {"node_id": "153", "exception_type": "torch.OutOfMemoryError"}]], "ran out of GPU memory"),
])
def test_execution_errors_and_interruptions_are_told_apart(env, messages, text):
    finish_after(env, outputs={}, status={"status_str": "error", "completed": False, "messages": messages})
    job = env.run()
    assert (job["status"], job["error"]["kind"]) == ("FAILED", "provider_failure")
    assert text in job["message"] and "<b>" not in job["message"]
    assert env.pod.views == []


@pytest.mark.parametrize("outputs,text", [
    ({}, "no video"),
    ({"119": {"gifs": [{"filename": "../../x.mp4", "subfolder": "", "type": "output"}]}}, "unsafe"),
])
def test_an_unusable_result_fails_without_a_download(env, outputs, text):
    finish_after(env, outputs=outputs)
    job = env.run()
    assert job["status"] == "FAILED" and text in job["message"]
    assert env.pod.views == [] and env.saved() == []


def test_a_download_that_fails_keeps_none_of_the_outputs(env):
    files = [{"filename": f"v{i}.mp4", "subfolder": "", "type": "output"} for i in (1, 2)]
    env.pod.streams = [FakeStream(200, b"first", {"Content-Type": "video/mp4"}),
                       *[FakeStream(200, b"second", {"Content-Type": "video/mp4"}, cut=2) for _ in range(50)]]
    finish_after(env, outputs={"119": {"gifs": files}})
    job = env.run()
    assert job["status"] == "FAILED" and "cut off" in job["message"]
    assert job["outputs"] == [] and env.saved() == []


# === cancel =================================================================

def test_cancel_before_the_submit_sends_nothing(env):
    env.pod.on_upload = env.cancel
    job = env.run()
    assert (job["status"], job["cancel_requested"]) == ("CANCELLED", True)
    assert "nothing was sent" in job["message"].lower()
    assert env.pod.prompts == [] and env.urls == []


def test_cancel_during_the_submit_still_reaches_the_pod(env):
    def on_prompt(doc):
        env.cancel()
        env.pod.accept(doc["prompt_id"])
        return ok({"prompt_id": doc["prompt_id"]})

    env.pod.on_prompt = on_prompt
    job = env.run()
    assert job["status"] == "CANCELLED" and "stopped" in job["message"].lower()
    assert env.pod.pending == [] and env.pod.running == []


@pytest.mark.parametrize("queued", [True, False])
def test_cancel_during_a_submit_whose_reply_is_lost(env, queued):
    def on_prompt(doc):
        env.cancel()
        if queued:
            env.pod.accept(doc["prompt_id"])
        raise PodError("timeout")

    env.pod.on_prompt = on_prompt
    job = env.run()
    assert job["status"] == "CANCELLED" and env.pod.pending == []
    # Without a sign of the job, the request may still arrive.
    assert ("may still be running" in job["message"]) is (not queued)


@pytest.mark.parametrize("endpoint", [200, 404, 405])
@pytest.mark.parametrize("started", [False, True])
def test_cancel_stops_only_our_job(env, endpoint, started):
    env.pod.cancel_status = endpoint
    state = {"n": 0}

    def on_lookup():
        state["n"] += 1
        if state["n"] == 1:
            if started:
                env.pod.start()
            else:
                env.pod.running.append("someone-else")
            env.pod.pending.append("another")
        if state["n"] == 2:
            env.cancel()

    env.pod.on_lookup = on_lookup
    job = env.run()
    ours = job["remote_job_id"]
    assert job["status"] == "CANCELLED" and "may still" not in job["message"]
    assert ours not in env.pod.pending + env.pod.running
    assert env.pod.pending == ["another"] and env.pod.running == ([] if started else ["someone-else"])
    interrupts = [doc for path, doc in env.pod.posts if path == "/interrupt"]
    assert interrupts == ([{"prompt_id": ours}] if started and endpoint != 200 else [])


def test_a_job_that_starts_between_the_delete_and_the_check_is_interrupted(env):
    env.pod.cancel_status = 404
    real_post = env.pod._post

    def post(path, doc):
        if path == "/queue" and env.pod.pending:
            env.pod.start()
        return real_post(path, doc)

    env.pod._post = post
    state = {"n": 0}

    def on_lookup():
        state["n"] += 1
        if state["n"] == 1:
            env.cancel()

    env.pod.on_lookup = on_lookup
    job = env.run()
    assert job["status"] == "CANCELLED" and "may still" not in job["message"]
    assert env.pod.running == []


@pytest.mark.parametrize("trouble", ["ignored", "stopped"])
def test_a_cancel_the_pod_does_not_confirm_says_so(env, trouble):
    def on_lookup():
        env.pod.on_lookup = None
        env.pod.start()
        env.pod.ignores_cancel = trouble == "ignored"
        env.cancel()
        env.pod.stopped = trouble == "stopped"

    env.pod.on_lookup = on_lookup
    job = env.run()
    assert job["status"] == "CANCELLED" and "may still be running" in job["message"]


def test_cancel_during_the_download_keeps_nothing(env):
    class Cancelling(FakeStream):
        def read(self):
            if not self.closed and env.store.list_jobs()[0]["status"] == "RUNNING":
                env.cancel()
            env.clock.sleep(1)
            return super().read()

    env.pod.streams = [Cancelling(200, b"0123456789", {"Content-Type": "video/mp4"})]
    finish_after(env)
    job = env.run()
    assert job["status"] == "CANCELLED" and job["outputs"] == [] and env.saved() == []
    assert "already finished" in job["message"]


def test_a_cancel_that_lands_as_the_result_is_saved_wins(env, monkeypatch):
    real = service.download.save

    def save(*args, **kwargs):
        path = real(*args, **kwargs)
        env.cancel()
        return path

    monkeypatch.setattr(service.download, "save", save)
    finish_after(env)
    job = env.run()
    assert job["status"] == "CANCELLED" and job["outputs"] == [] and env.saved() == []


def test_cancel_while_the_lost_reply_is_looked_up(env):
    env.pod.on_prompt = lambda doc: ok({})

    def on_lookup():
        env.pod.on_lookup = None
        env.cancel()

    env.pod.on_lookup = on_lookup
    job = env.run()
    assert job["status"] == "CANCELLED" and "may still be running" in job["message"]
    assert len(env.pod.prompts) == 1


# === the connection changes while a job runs ================================

@pytest.mark.parametrize("change", [connection.clear, lambda: connection.save(OTHER_ORIGIN)])
def test_a_running_job_stays_on_its_own_pod(env, change):
    env.pod.on_upload = change  # FakeComfy refuses any other address
    finish_after(env)
    job = env.run()
    assert job["status"] == "COMPLETED"
    assert set(env.urls) == {f"wss://{HOST}/ws?clientId={env.pod.prompts[0]['client_id']}"}


def test_the_parsed_workflow_is_not_changed_by_a_run(env, monkeypatch):
    from backend.remote_comfyui import readiness

    checked = []
    real = readiness.check
    monkeypatch.setattr(readiness, "check", lambda *a: checked.append(real(*a)) or checked[-1])
    finish_after(env)
    env.run()
    assert checked[0].manifest.api == manifest()["api"]


def test_an_unexpected_error_ends_the_job_without_details(env, caplog):
    def broken():
        raise RuntimeError(f"boom {ORIGIN}")

    env.pod.on_lookup = broken
    job = env.run()
    assert (job["status"], job["error"]["kind"]) == ("FAILED", "provider_failure")
    assert "may still be running" in job["message"]
    assert "boom" not in job["message"] and POD_ID not in caplog.text


def test_an_unexpected_error_while_cancelling_is_not_a_confirmed_stop(env):
    def on_lookup():
        env.pod.on_lookup = None
        env.cancel()
        env.pod.overrides[f"POST /api/jobs/{env.pod.prompts[0]['prompt_id']}/cancel"] = RuntimeError("boom")

    env.pod.on_lookup = on_lookup
    job = env.run()
    assert job["status"] == "CANCELLED" and "may still be running" in job["message"]


# === restart ================================================================

@pytest.mark.parametrize("submitted", [True, False])
def test_a_restart_follows_the_job_and_never_submits(env, submitted):
    job = env.stored(submitted=submitted)
    env.pod.pending.append(job["remote_job_id"])
    finish_after(env)
    assert service.resume_pending() == {"failed": [], "resumed": [job["job_id"]]}
    done = env.wait(job["job_id"])
    assert done["status"] == "COMPLETED" and done["remote_status"] == "submitted"
    assert env.pod.prompts == [] and env.pod.uploads == []
    assert env.urls == [f"wss://{HOST}/ws?clientId={job['request']['client_id']}"]


def test_a_job_that_finished_while_studio_was_off_is_saved_even_after_the_limit(env):
    job = env.stored(submitted=True)
    env.pod.pending.append(job["remote_job_id"])
    env.pod.finish()
    env.clock.now += 2 * service.JOB_TIMEOUT_S
    service.resume_pending()
    assert env.wait(job["job_id"])["status"] == "COMPLETED"


def test_a_resumed_job_keeps_its_original_time_limit(env):
    job = env.stored(submitted=True)
    env.pod.pending.append(job["remote_job_id"])
    env.clock.now += service.JOB_TIMEOUT_S - 60
    started = env.clock.now
    service.resume_pending()
    assert env.wait(job["job_id"])["status"] == "TIMED_OUT"
    assert env.clock.now - started < 180


@pytest.mark.parametrize("submitted,text", [(True, "no longer has this job"), (False, "may still have run")])
def test_a_restart_that_finds_nothing_ends_clearly(env, submitted, text):
    job = env.stored(submitted=submitted)
    service.resume_pending()
    done = env.wait(job["job_id"])
    assert done["status"] == "FAILED" and text in done["message"]
    assert env.pod.prompts == []


def test_a_job_that_was_never_sent_fails_without_contacting_the_pod(env):
    job = env.stored(submitted=False, remote_job_id=None)
    assert service.resume_pending() == {"failed": [job["job_id"]], "resumed": []}
    done = env.store.get_job(job["job_id"])
    assert (done["status"], done["error"]["kind"]) == ("FAILED", "interrupted")
    assert "not sent" in done["message"] and env.pod.paths == []


@pytest.mark.parametrize("change", [
    lambda: connection.save(OTHER_ORIGIN),
    connection.clear,
    lambda: settings_store.set_app_pref(settings_store.REMOTE_COMFYUI_CONNECTION_PREF, "https://evil.example"),
])
def test_another_connection_fails_the_job_without_contacting_any_pod(env, change):
    job = env.stored(submitted=True)
    change()
    assert service.resume_pending() == {"failed": [job["job_id"]], "resumed": []}
    done = env.store.get_job(job["job_id"])
    assert (done["status"], done["error"]["kind"]) == ("FAILED", "interrupted")
    assert "may still be running" in done["message"]
    assert env.pod.paths == [] and env.urls == []


@pytest.mark.parametrize("request_change", [
    {"pod_fingerprint": None}, {"pod_fingerprint": "x"}, {"client_id": None}, {"client_id": "a&b=c"},
    {"output": None}, {"output": {"node": "119", "kind": "audio"}}, {"output": {"node": 5, "kind": "video"}},
    {"stages": ["x"]},
])
def test_a_damaged_record_fails_without_contacting_any_pod(env, request_change):
    job = env.stored(submitted=True, request=request_change)
    assert service.resume_pending()["failed"] == [job["job_id"]]
    assert env.store.get_job(job["job_id"])["status"] == "FAILED"
    assert env.pod.paths == [] and env.urls == []


def test_a_damaged_prompt_id_fails_without_contacting_any_pod(env):
    job = env.stored(submitted=True, remote_job_id="../interrupt")
    assert service.resume_pending()["failed"] == [job["job_id"]]
    assert env.pod.paths == []


def test_a_job_is_resumed_once(env):
    entered, release = threading.Event(), threading.Event()

    def on_lookup():
        entered.set()
        assert release.wait(WAIT)

    job = env.stored(submitted=True)
    env.pod.pending.append(job["remote_job_id"])
    env.pod.on_lookup = on_lookup
    assert service.resume_pending()["resumed"] == [job["job_id"]]
    try:
        assert entered.wait(WAIT)
        assert service.resume_pending() == {"failed": [], "resumed": []}
    finally:
        env.store.request_cancel(job["job_id"])
        release.set()
    env.wait(job["job_id"])


def test_a_finished_job_is_left_alone(env):
    job = env.stored(submitted=True)
    env.store.request_cancel(job["job_id"])
    before = env.store.get_job(job["job_id"])
    assert service.resume_pending() == {"failed": [], "resumed": []}
    assert env.store.get_job(job["job_id"]) == before and env.pod.paths == []


# === the other generation service leaves these jobs alone ===================

def test_the_key_based_service_neither_fails_nor_follows_our_jobs(env):
    sent = env.stored(submitted=True)
    unsent = env.stored(submitted=False, remote_job_id=None)
    theirs = env.store.create_job(source="pipeline", provider="kie", model="m")
    summary = byok_service.resume_pending()
    assert summary == {"failed": [theirs["job_id"]], "resumed": []}
    for job in (sent, unsent):
        assert env.store.get_job(job["job_id"]) == job


def test_startup_settles_our_jobs_first_and_never_raises(env, monkeypatch, capsys):
    from backend import main

    tree = ast.parse(Path(main.__file__).read_text(encoding="utf-8"))
    calls = [n.func.id for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)]
    order = ["_save_mcp_runs_on_startup", "_resume_remote_comfyui_jobs_on_startup",
             "_resume_generation_jobs_on_startup"]
    assert [c for c in calls if c in order] == order

    def broken():
        raise RuntimeError(f"boom {ORIGIN}")

    job = env.stored(submitted=False, remote_job_id=None)
    assert main._resume_remote_comfyui_jobs_on_startup() == {"failed": [job["job_id"]], "resumed": []}
    monkeypatch.setattr(service, "resume_pending", broken)
    assert main._resume_remote_comfyui_jobs_on_startup() is None
    assert POD_ID not in capsys.readouterr().out


# === the URL never leaves the backend =======================================

def test_the_url_is_in_no_row_event_reply_or_log(env, tmp_path, caplog, capfd):
    caplog.set_level(logging.DEBUG)
    texts = []

    def run(**changes):
        r = env.post(**changes)
        texts.append(r.text)
        if r.status_code == 200:
            job_id = r.json()["job"]["job_id"]
            env.wait(job_id)
            texts.append(env.client.get(f"/api/jobs/{job_id}").text)

    finish_after(env)
    run()
    leak = {"node_id": HOST, "exception_type": ORIGIN, "exception_message": ORIGIN, "traceback": [ORIGIN]}
    finish_after(env, outputs={}, status={"status_str": "error", "completed": False,
                                          "messages": [["execution_error", leak]]})
    run()
    finish_after(env, outputs={"119": {"gifs": [{"filename": f"{HOST}.mp4", "subfolder": ORIGIN, "type": "output"}]}})
    run()
    finish_after(env, outputs={"119": {"gifs": [{"filename": f"{HOST}.mp4", "subfolder": "", "type": "output"}]}})
    env.pod.streams = [FakeStream(404, ORIGIN.encode(), {"ETag": f'"{ORIGIN}"'}) for _ in range(20)]
    run()
    env.pod.streams = []
    env.pod.on_lookup = None
    for reply in (PodError("timeout"), HttpResponse(502, ORIGIN.encode()), ok({"prompt_id": HOST}),
                  HttpResponse(400, json.dumps({"error": {"message": ORIGIN},
                                                "node_errors": {ORIGIN: {"class_type": ORIGIN}}}).encode())):
        env.pod.overrides["POST /prompt"] = reply
        run()
    env.pod.overrides = {"POST /upload/image": ok({"name": ORIGIN})}
    run()
    env.pod.overrides = {}

    # Labels of the manifest that readiness does not show.
    env.pod.files = {"i2v.json": workflow(manifest(stages={"153": f"Sampling on {HOST}"}))}
    run()
    api = manifest()["api"]
    api[HOST] = api.pop("119")
    env.pod.files = {"i2v.json": workflow(manifest(api=api, output={"kind": "video", "node": HOST}, stages={}))}
    run()
    api = manifest()["api"]
    api["153"]["class_type"] = f"Sampler {HOST}"
    env.pod.files = {"i2v.json": workflow(manifest(api=api))}
    env.pod.node_classes.add(f"Sampler {HOST}")
    env.pod.overrides["POST /prompt"] = HttpResponse(400, json.dumps(
        {"error": {}, "node_errors": {"153": {}}}).encode())
    run()
    assert len(texts) > 15

    out, err = capfd.readouterr()
    rows = b"".join(p.read_bytes() for p in tmp_path.glob("app.db*"))
    stored = rows.replace(ORIGIN.encode(), b"", 1)  # the connection pref itself
    texts += [json.dumps([job for _, job in env.events]), json.dumps(env.store.list_jobs()), caplog.text, out, err]
    for text in texts:
        assert POD_ID not in text.lower() and "proxy.runpod.net" not in text
    assert POD_ID.encode() not in stored
    assert all(POD_ID not in name for name in env.saved())
