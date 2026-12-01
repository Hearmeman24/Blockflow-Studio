"""Remote ComfyUI: posting, finding and cancelling one prompt, reading its
result, uploading an input and downloading an output. No job store here."""
from __future__ import annotations

import http.server
import itertools
import json
import logging
import threading

import pytest
from remote_comfyui_fakes import (
    BAD_LOCATIONS,
    HOST,
    ORIGIN,
    POD_ID,
    SECRET_HOST,
    FakeComfy,
    FakeStream,
    FakeTime,
    LoopbackTransport,
    ok,
    redirect_server,
)

from backend.remote_comfyui import comfy, download, states
from backend.remote_comfyui.client import HttpResponse, HttpTransport, LocalFileError, PodClient, PodError
from backend.remote_comfyui.comfy import Place
from backend.remote_comfyui.connection import parse_origin
from backend.remote_comfyui.states import InvalidTransition, RunEvent, RunState

OURS = "0f8fad5b-d9cb-469f-a165-70867728950e"
OTHER = "7c9e6679-7425-40de-944b-e07fc1f90ae7"


@pytest.fixture
def pod():
    return FakeComfy()


@pytest.fixture
def client(pod):
    return PodClient(parse_origin(ORIGIN), pod)


# === run lifecycle ==========================================================

S, E = RunState, RunEvent
RUN = {
    (S.PREPARING, E.SEND): S.SUBMITTING,
    (S.PREPARING, E.FAIL): S.FAILED,
    (S.PREPARING, E.CANCEL): S.CANCELLED,
    (S.SUBMITTING, E.ACCEPT): S.FOLLOWING,
    (S.SUBMITTING, E.LOSE_REPLY): S.CONFIRMING,
    (S.SUBMITTING, E.FAIL): S.FAILED,
    (S.SUBMITTING, E.CANCEL): S.CANCELLING,
    (S.CONFIRMING, E.ACCEPT): S.FOLLOWING,
    (S.CONFIRMING, E.FAIL): S.FAILED,
    (S.CONFIRMING, E.EXPIRE): S.EXPIRING,
    (S.CONFIRMING, E.CANCEL): S.CANCELLING,
    (S.FOLLOWING, E.FINISH): S.DOWNLOADING,
    (S.FOLLOWING, E.FAIL): S.FAILED,
    (S.FOLLOWING, E.EXPIRE): S.EXPIRING,
    (S.FOLLOWING, E.CANCEL): S.CANCELLING,
    (S.DOWNLOADING, E.SAVE): S.COMPLETED,
    (S.DOWNLOADING, E.FAIL): S.FAILED,
    (S.DOWNLOADING, E.CANCEL): S.CANCELLED,
    (S.EXPIRING, E.STOP_ENDED): S.TIMED_OUT,
    (S.EXPIRING, E.FAIL): S.FAILED,
    (S.EXPIRING, E.CANCEL): S.CANCELLING,
    (S.CANCELLING, E.STOP_ENDED): S.CANCELLED,
}


@pytest.mark.parametrize("pair", list(itertools.product(S, E)))
def test_every_run_state_and_event(pair):
    if pair in RUN:
        assert states.next_run(*pair) is RUN[pair]
    else:
        with pytest.raises(InvalidTransition):
            states.next_run(*pair)


def test_every_state_that_is_not_final_has_an_exit():
    final = {S.COMPLETED, S.FAILED, S.CANCELLED, S.TIMED_OUT}
    assert {s for s in S if not states.RUN_TRANSITIONS[s]} == final


# === submit =================================================================

def test_submit_sends_the_graph_once_with_our_ids(pod, client):
    assert comfy.submit(client, {"1": {}}, OURS, "client-1") == comfy.Accepted()
    assert pod.prompts == [{"prompt": {"1": {}}, "prompt_id": OURS, "client_id": "client-1"}]
    assert comfy.find(client, OURS).place is Place.QUEUED


@pytest.mark.parametrize("reply", [
    PodError("timeout"), PodError("unreachable"), PodError("too_large"),
    HttpResponse(302, b""), HttpResponse(404, b""), HttpResponse(502, b"<html>" + ORIGIN.encode()),
    HttpResponse(400, b"<html>"), HttpResponse(400, b"{}"), HttpResponse(400, b""),
    ok(b"<html>"), ok({}), ok([]), ok({"prompt_id": None}), ok({"prompt_id": 5}), ok({"prompt_id": ""}),
])
def test_an_unclear_reply_is_uncertain_and_never_sent_again(pod, client, reply):
    pod.overrides["POST /prompt"] = reply
    assert comfy.submit(client, {}, OURS, "c") == comfy.Uncertain()
    assert pod.paths == ["POST /prompt"]


def test_another_id_is_reported(pod, client):
    pod.overrides["POST /prompt"] = ok({"prompt_id": OTHER})
    assert comfy.submit(client, {}, OURS, "c") == comfy.OtherId(OTHER)
    pod.overrides["POST /prompt"] = ok({"prompt_id": "../queue?x=" + "y" * 500})
    assert comfy.submit(client, {}, OURS, "c") == comfy.OtherId(None)  # not safe to use


def test_a_refused_graph_names_only_nodes(pod, client):
    pod.overrides["POST /prompt"] = HttpResponse(400, json.dumps({
        "error": {"type": "prompt_outputs_failed_validation", "message": f"secret {ORIGIN}", "details": "boom"},
        "node_errors": {"153": {"class_type": "X", "errors": [{"message": ORIGIN}]}, "nope": {}, "121": {}},
    }).encode())
    assert comfy.submit(client, {}, OURS, "c") == comfy.Refused(("153", "nope", "121"))
    pod.overrides["POST /prompt"] = HttpResponse(400, json.dumps({
        "error": {"type": "invalid_prompt_id"}, "node_errors": {}}).encode())
    assert comfy.submit(client, {}, OURS, "c") == comfy.Refused(())


# === find ===================================================================

def test_find_looks_in_the_queue_before_the_history(pod, client):
    assert comfy.find(client, OURS).place is Place.ABSENT
    assert pod.paths == ["/queue", f"/history/{OURS}"]  # a job that ends in between is still found
    pod.accept(OTHER)
    pod.accept(OURS)
    assert comfy.find(client, OURS).place is Place.QUEUED
    pod.start(OURS)
    assert comfy.find(client, OURS).place is Place.RUNNING
    pod.finish(OURS)
    found = comfy.find(client, OURS)
    assert found.place is Place.FINISHED and found.entry["outputs"]


@pytest.mark.parametrize("path,reply", [
    ("/queue", HttpResponse(404, b"")), ("/queue", ok([])), ("/queue", ok({"queue_running": []})),
    ("/queue", ok({"queue_running": {}, "queue_pending": []})), ("/queue", ok(b"<html>")),
    (f"/history/{OURS}", HttpResponse(404, b"")), (f"/history/{OURS}", ok([])),
    (f"/history/{OURS}", ok({OURS: "x"})),
])
def test_an_unusable_lookup_is_never_absent(pod, client, path, reply):
    pod.overrides[path] = reply
    with pytest.raises(PodError):
        comfy.find(client, OURS)


def test_only_the_queue_and_the_history_may_be_large(pod, client):
    comfy.find(client, OURS)
    client.confirm_reachable()
    assert pod.limits == {"/queue": 8 * 1024 * 1024, f"/history/{OURS}": 8 * 1024 * 1024,
                          "/system_stats": 2 * 1024 * 1024}


def test_find_skips_odd_queue_items(pod, client):
    pod.overrides["/queue"] = ok({"queue_running": [None, [], [1], "x", {"1": OURS}], "queue_pending": [[0, OURS]]})
    assert comfy.find(client, OURS).place is Place.QUEUED


# === cancel =================================================================

@pytest.mark.parametrize("bad", ["", "../x", "a/b", "a b", "x" * 100, "é", None])
def test_a_cancel_without_a_safe_id_is_never_sent(pod, client, bad):
    with pytest.raises(ValueError):
        comfy.cancel(client, bad)
    assert pod.paths == []


@pytest.mark.parametrize("started", [False, True])
def test_cancel_uses_the_job_endpoint_and_touches_only_our_job(pod, client, started):
    pod.accept(OTHER)
    pod.accept(OURS)
    if started:
        pod.start(OURS)
    assert comfy.cancel(client, OURS) is True
    assert pod.pending == [OTHER] and pod.running == []
    assert pod.posts == [(f"/api/jobs/{OURS}/cancel", {})]
    assert comfy.cancel(client, OURS) is False


@pytest.mark.parametrize("status", [404, 405])
def test_without_the_endpoint_a_queued_job_is_only_deleted(pod, client, status):
    pod.cancel_status = status
    pod.accept(OTHER)
    pod.start(OTHER)
    pod.accept(OURS)
    comfy.cancel(client, OURS)
    assert "/system_stats" in pod.paths
    assert [p for p, _ in pod.posts] == [f"/api/jobs/{OURS}/cancel", "/queue"]  # nothing to interrupt
    assert pod.pending == [] and pod.running == [OTHER]


def test_without_the_endpoint_a_running_job_is_interrupted_by_id(pod, client):
    pod.cancel_status = 404
    pod.accept(OURS)
    pod.start(OURS)
    comfy.cancel(client, OURS)
    assert pod.posts[1:] == [("/queue", {"delete": [OURS]}), ("/interrupt", {"prompt_id": OURS})]
    assert pod.running == []


def test_a_stopped_pods_404_is_not_a_missing_endpoint(pod, client):
    pod.stopped = True
    with pytest.raises(PodError):
        comfy.cancel(client, OURS)
    assert pod.posts == []


# === result =================================================================

VIDEO = {"filename": "a b.mp4", "subfolder": "x/y", "type": "output"}


def entry(outputs, status=None):
    return {"outputs": outputs, "status": status or {"status_str": "success", "completed": True, "messages": []}}


@pytest.mark.parametrize("key", ["gifs", "images", "videos", "video"])
def test_reads_the_files_of_the_output_node_only(key):
    files = comfy.read_result(entry({"119": {key: [VIDEO]}, "5": {"images": [{**VIDEO, "filename": "z.mp4"}]}}),
                              "119", "video")
    assert files == (comfy.OutputFile("a b.mp4", "x/y", "output"),)
    assert files[0].view_path == "/view?filename=a%20b.mp4&subfolder=x%2Fy&type=output"


def test_reads_several_files_once_each_and_only_of_the_right_kind():
    second = {**VIDEO, "filename": "b.WEBM"}
    files = comfy.read_result(
        entry({"119": {"gifs": [VIDEO, second, VIDEO, {**VIDEO, "filename": "poster.png"}], "text": ["x"]}}),
        "119", "video")
    assert [f.filename for f in files] == ["a b.mp4", "b.WEBM"]


@pytest.mark.parametrize("outputs", [
    {}, {"119": {}}, {"119": {"gifs": []}}, {"119": None}, {"119": {"gifs": "x"}}, {"119": {"text": ["hi"]}},
    {"119": {"gifs": [{**VIDEO, "filename": "poster.png"}]}}, {"5": {"gifs": [VIDEO]}}, None, [],
])
def test_no_usable_output_is_a_clear_error(outputs):
    with pytest.raises(comfy.ResultError, match="no video"):
        comfy.read_result(entry(outputs), "119", "video")


@pytest.mark.parametrize("change", [
    {"filename": "../x.mp4"}, {"filename": "a/b.mp4"}, {"filename": "a\\b.mp4"}, {"filename": "/etc/x.mp4"},
    {"filename": ".."}, {"filename": ""}, {"filename": 5}, {"filename": "a\x00.mp4"}, {"filename": "a\n.mp4"},
    {"filename": "\ud800.mp4"}, {"filename": "x" * 300 + ".mp4"}, {"filename": "blake3:abc.mp4"},
    {"filename": "x.mp4 [input]"}, {"filename": "a%2e.mp4"},
    {"subfolder": "../x"}, {"subfolder": "/abs"}, {"subfolder": "a//b"}, {"subfolder": "a\\b"},
    {"subfolder": None}, {"subfolder": "%2e%2e"}, {"type": "input"}, {"type": "../"}, {"type": None}, {"type": []},
])
def test_an_unsafe_output_name_refuses_the_result(change):
    with pytest.raises(comfy.ResultError, match="unsafe"):
        comfy.read_result(entry({"119": {"gifs": [VIDEO, {**VIDEO, **change}]}}), "119", "video")


def test_too_many_outputs_are_refused_rather_than_dropped():
    many = [{**VIDEO, "filename": f"{i}.mp4"} for i in range(comfy.MAX_OUTPUTS + 1)]
    with pytest.raises(comfy.ResultError, match="more than"):
        comfy.read_result(entry({"119": {"gifs": many}}), "119", "video")


def failed(*messages):
    return entry({}, {"status_str": "error", "completed": False, "messages": list(messages)})


@pytest.mark.parametrize("doc,expected", [
    (failed(["execution_interrupted", {"node_id": "153"}]), comfy.Interrupted()),
    (failed(["execution_error", {"node_id": "153", "exception_message": ORIGIN, "exception_type": "ValueError"}]),
     comfy.ExecutionFailed("153", False)),
    (failed(["execution_start", {}], ["execution_error", {"node_id": "1", "exception_type": "torch.OutOfMemoryError"}]),
     comfy.ExecutionFailed("1", True)),
    (failed(["execution_error", {"node_id": 5, "exception_type": []}]), comfy.ExecutionFailed(None, False)),
    (failed(), comfy.ExecutionFailed(None, False)),
    (failed(None, [], ["execution_error"], "x", {"a": 1}), comfy.ExecutionFailed(None, False)),
    ({"outputs": {}, "status": {"status_str": "error", "messages": None}}, comfy.ExecutionFailed(None, False)),
])
def test_tells_an_interruption_from_an_error(doc, expected):
    with pytest.raises(comfy.ExecutionEnded) as err:
        comfy.read_result(doc, "119", "video")
    assert err.value.reason == expected
    assert "proxy.runpod.net" not in str(err.value)


def test_a_history_entry_without_a_status_counts_by_its_outputs():
    assert comfy.read_result({"outputs": {"119": {"gifs": [VIDEO]}}, "status": None}, "119", "video")
    with pytest.raises(comfy.ResultError):
        comfy.read_result({"outputs": {}}, "119", "video")


# === upload =================================================================

def test_upload_streams_the_file_under_our_name(pod, client, tmp_path):
    path = tmp_path / "private name.png"
    content = bytes(range(256)) * 5000
    path.write_bytes(content)
    checks = []
    client.upload_input(path, "blockflow_1.png", lambda: checks.append(1))
    assert pod.uploads == [("blockflow_1.png", content)]
    assert len(checks) > 1  # a cancel can stop it


@pytest.mark.parametrize("reply", [
    ok({"name": "other.png", "subfolder": "", "type": "input"}),
    ok({"name": "n.png", "subfolder": "x", "type": "input"}),
    ok({"name": "n.png", "subfolder": "", "type": "output"}),
    ok({}), ok([]), ok(b"<html>"), HttpResponse(413, b"<html>"), HttpResponse(404, b""), HttpResponse(302, b""),
    PodError("timeout"),
])
def test_an_unexpected_upload_reply_is_an_error(pod, client, tmp_path, reply):
    path = tmp_path / "a.png"
    path.write_bytes(b"x")
    pod.overrides["POST /upload/image"] = reply
    with pytest.raises(PodError):
        client.upload_input(path, "n.png", lambda: None)


def test_upload_limits_and_local_problems_are_about_the_file(pod, client, tmp_path, monkeypatch):
    path = tmp_path / "a.png"
    with pytest.raises(LocalFileError, match="could not be read"):
        client.upload_input(path, "n.png", lambda: None)
    path.write_bytes(b"")
    with pytest.raises(LocalFileError, match="empty"):
        client.upload_input(path, "n.png", lambda: None)
    path.write_bytes(b"12345")
    monkeypatch.setattr("backend.remote_comfyui.client.MAX_UPLOAD_BYTES", 4)
    with pytest.raises(LocalFileError, match="larger"):
        client.upload_input(path, "n.png", lambda: None)
    assert pod.paths == [] and pod.uploads == []


def test_an_upload_can_be_stopped_part_way(pod, client, tmp_path):
    class Stop(Exception):
        pass

    def stop():
        raise Stop

    path = tmp_path / "a.png"
    path.write_bytes(b"x")
    with pytest.raises(Stop):
        client.upload_input(path, "n.png", stop)
    assert pod.uploads == []


# === the real transport, against a loopback server ==========================

class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802 - http.server hook
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.seen.append((self.path, self.headers["Content-Type"], body))
        self.send_response(302 if self.path == "/redirect" else 400)
        if self.path == "/redirect":
            self.send_header("Location", "/elsewhere")
        self.end_headers()
        if self.path != "/redirect":
            self.wfile.write(b"e" * (500 if self.path == "/big" else 5))

    def do_GET(self):  # noqa: N802 - http.server hook
        self.server.seen.append((self.path, self.headers.get("Range"), b""))
        self.send_response(404 if self.path == "/missing" else 302 if self.path == "/redirect" else 200)
        if self.path == "/redirect":
            self.send_header("Location", "/elsewhere")
        self.send_header("Content-Length", "10")
        self.send_header("ETag", '"abc"')
        self.end_headers()
        self.wfile.write(b"x" * (4 if self.path == "/cut" else 10))

    def log_message(self, *args):
        pass


@pytest.fixture
def server():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    srv.seen = []
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield srv
    srv.shutdown()
    srv.server_close()


def test_transport_posts_and_reads_an_error_body_only_when_asked(server):
    base = f"http://127.0.0.1:{server.server_port}"
    post = HttpTransport()
    headers = {"Content-Type": "application/json", "Content-Length": "4"}
    assert post("POST", base + "/a", headers, 5, 100, body=b"body") == HttpResponse(400, b"")
    assert post("POST", base + "/a", headers, 5, 100, body=iter([b"bo", b"dy"]), error_bytes=100).body == b"eeeee"
    assert post("POST", base + "/big", headers, 5, 100, body=b"body", error_bytes=100).body == b""
    assert post("POST", base + "/redirect", headers, 5, 100, body=b"body").status == 302
    assert [(p, b) for p, _, b in server.seen] == [
        ("/a", b"body"), ("/a", b"body"), ("/big", b"body"), ("/redirect", b"body")]


def test_transport_streams_a_download_and_shows_a_cut(server):
    base = f"http://127.0.0.1:{server.server_port}"
    stream = HttpTransport().open(base + "/ok", {"Range": "bytes=1-"}, 5)
    assert (stream.status, stream.length, stream.chunked, stream.headers["etag"]) == (200, 10, False, '"abc"')
    assert stream.read() + stream.read() == b"x" * 10
    stream.close()
    cut = HttpTransport().open(base + "/cut", {}, 5)
    assert cut.length == 10
    assert b"".join(iter(cut.read, b"")) == b"xxxx"
    cut.close()
    for path, status in (("/missing", 404), ("/redirect", 302)):
        refused = HttpTransport().open(base + path, {}, 5)
        assert (refused.status, refused.read()) == (status, b"")  # an error page is never read
        refused.close()
    assert "/elsewhere" not in [p for p, _, _ in server.seen]
    with pytest.raises(PodError) as err:
        HttpTransport().open("http://127.0.0.1:1/secret", {}, 1)
    assert err.value.kind == "unreachable"


@pytest.mark.parametrize("location", BAD_LOCATIONS)
def test_a_redirect_of_an_upload_or_a_download_is_a_fixed_error(tmp_path, location, caplog):
    caplog.set_level(logging.DEBUG)
    path = tmp_path / "a.png"
    path.write_bytes(b"x")
    with redirect_server(302, location) as (base, seen):
        transport = LoopbackTransport(base)
        with pytest.raises(PodError) as err:
            PodClient(parse_origin(ORIGIN), transport).upload_input(path, "n.png", lambda: None)
        assert err.value.kind == "redirect"
        with pytest.raises(download.DownloadError) as failed:
            save(transport, tmp_path)
    assert seen == ["/upload/image", *["/view?filename=a.mp4&subfolder=&type=output"] * download.MAX_TRIES]
    for text in (str(err.value), str(failed.value), caplog.text):
        assert SECRET_HOST not in text and HOST not in text
    assert leftovers(tmp_path) == []


@pytest.mark.parametrize("error", [ValueError("ours"), OSError("ours"), LocalFileError("ours"), PodError("timeout")])
def test_an_error_of_the_upload_check_is_never_a_connection_error(server, tmp_path, error):
    def check():
        raise error

    server.handle_error = lambda *_args: None  # it is cut off, which it would print
    path = tmp_path / "a.png"
    path.write_bytes(b"x")
    transport = LoopbackTransport(f"http://127.0.0.1:{server.server_port}")
    with pytest.raises(type(error)) as err:
        PodClient(parse_origin(ORIGIN), transport).upload_input(path, "n.png", check)
    assert err.value is error


# === download ===============================================================

DATA = b"0123456789abcdef"
FILE = comfy.OutputFile("a.mp4", "", "output")
MP4 = {"Content-Type": "video/mp4"}
TAGGED = {**MP4, "ETag": '"v1"'}


def part(start, total=len(DATA), tag='"v1"', **kwargs):
    body = DATA[start:]
    return FakeStream(206, body, {**MP4, "ETag": tag, "Content-Range": f"bytes {start}-{len(DATA) - 1}/{total}"},
                      **kwargs)


def save(pod, tmp_path, **kwargs):
    clock = FakeTime()
    return download.save(parse_origin(ORIGIN), pod, FILE, "video", tmp_path / "out", "job_1",
                         check=kwargs.pop("check", lambda: None), sleep=clock.sleep, monotonic=clock, **kwargs)


def leftovers(tmp_path):
    return sorted(p.name for p in (tmp_path / "out").iterdir())


def test_saves_under_our_own_name(pod, tmp_path):
    pod.streams = [FakeStream(200, DATA, MP4)]
    path = save(pod, tmp_path)
    assert path.name == "job_1.mp4" and path.read_bytes() == DATA
    assert leftovers(tmp_path) == ["job_1.mp4"]
    assert pod.views == [{"filename": "a.mp4", "subfolder": "", "type": "output"}]
    assert pod.view_headers[0]["Accept-Encoding"] == "identity" and "Range" not in pod.view_headers[0]


@pytest.mark.parametrize("error", [None, PodError("timeout"), PodError("unreachable")])
def test_a_cut_download_continues_where_it_stopped(pod, tmp_path, error):
    pod.streams = [FakeStream(200, DATA, TAGGED, cut=6, error=error), part(6)]
    assert save(pod, tmp_path).read_bytes() == DATA
    assert pod.view_headers[1]["Range"] == "bytes=6-"
    assert pod.view_headers[1]["If-Range"] == '"v1"'


@pytest.mark.parametrize("second", [
    FakeStream(200, DATA, TAGGED),                                 # Range not supported
    part(6, tag='"v2"'), part(6, tag='W/"v1"'), part(6, total=99), part(5),
    FakeStream(206, DATA[6:], TAGGED),                             # no Content-Range
    FakeStream(206, DATA[6:], {**TAGGED, "Content-Range": "bytes x"}),
    FakeStream(416, b"", {}),
])
def test_anything_but_the_rest_of_the_same_file_starts_again(pod, tmp_path, second):
    pod.streams = [FakeStream(200, DATA, TAGGED, cut=6), second, FakeStream(200, DATA, TAGGED)]
    assert save(pod, tmp_path).read_bytes() == DATA
    assert leftovers(tmp_path) == ["job_1.mp4"]


@pytest.mark.parametrize("headers", [MP4, {**MP4, "ETag": 'W/"v1"'}, {**MP4, "Last-Modified": "x"}])
def test_without_a_strong_etag_it_starts_again_instead_of_joining(pod, tmp_path, headers):
    pod.streams = [FakeStream(200, DATA, headers, cut=6), FakeStream(200, DATA, headers)]
    assert save(pod, tmp_path).read_bytes() == DATA
    assert "Range" not in pod.view_headers[1]


def test_a_download_that_is_always_cut_fails_and_leaves_nothing(pod, tmp_path):
    pod.streams = [FakeStream(200, DATA, MP4, cut=6) for _ in range(50)]
    with pytest.raises(download.DownloadError, match="cut off"):
        save(pod, tmp_path)
    assert len(pod.views) == download.MAX_TRIES
    assert leftovers(tmp_path) == []


def test_a_chunked_reply_is_complete_when_it_ends_and_one_without_any_end_is_refused(pod, tmp_path):
    pod.streams = [FakeStream(200, DATA, MP4, length=None, chunked=True)]
    assert save(pod, tmp_path).read_bytes() == DATA
    pod.streams = [FakeStream(200, DATA, MP4, length=None) for _ in range(50)]
    with pytest.raises(download.DownloadError):
        save(pod, tmp_path)
    assert leftovers(tmp_path) == ["job_1.mp4"]


@pytest.mark.parametrize("stream", [
    FakeStream(404, b""), FakeStream(302, b""), FakeStream(200, b"", MP4),
    FakeStream(200, DATA, {**MP4, "Content-Encoding": "gzip"}),
    FakeStream(200, DATA, {"Content-Type": "text/html"}),
    FakeStream(200, DATA, {"Content-Type": "image/png"}),
])
def test_what_is_not_the_video_is_refused(pod, tmp_path, stream):
    pod.streams = [stream] * 50
    with pytest.raises(download.DownloadError) as err:
        save(pod, tmp_path)
    assert HOST not in str(err.value) and POD_ID not in str(err.value)
    assert leftovers(tmp_path) == []


def test_the_size_limit_covers_the_declared_and_the_real_size(pod, tmp_path):
    for stream in (FakeStream(200, DATA, MP4), FakeStream(200, DATA, MP4, length=None, chunked=True)):
        pod.streams = [stream]
        with pytest.raises(download.DownloadError, match="larger"):
            save(pod, tmp_path, max_bytes=8)
        assert leftovers(tmp_path) == []


def test_a_disk_error_is_not_retried_and_leaves_nothing(pod, tmp_path, monkeypatch):
    def full(*args):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(download, "_write", full)
    with pytest.raises(download.DownloadError, match="could not be saved"):
        save(pod, tmp_path)
    assert len(pod.views) == 1 and leftovers(tmp_path) == []


def test_a_folder_that_cannot_be_made_is_a_clear_error(pod, tmp_path):
    (tmp_path / "out").write_text("a file")
    with pytest.raises(download.DownloadError, match="could not be saved"):
        save(pod, tmp_path)
    assert pod.views == []


def test_a_stopped_download_leaves_nothing(pod, tmp_path):
    class Stop(Exception):
        pass

    calls = itertools.count()

    def check():
        if next(calls) > 2:
            raise Stop

    stream = FakeStream(200, DATA, MP4)
    pod.streams = [stream]
    with pytest.raises(Stop):
        save(pod, tmp_path, check=check)
    assert stream.closed and leftovers(tmp_path) == []


def test_a_taken_name_is_never_overwritten(pod, tmp_path):
    (tmp_path / "out").mkdir()
    (tmp_path / "out" / "job_1.mp4").write_bytes(b"old")
    assert save(pod, tmp_path).name == "job_1-1.mp4"
    assert (tmp_path / "out" / "job_1.mp4").read_bytes() == b"old"
