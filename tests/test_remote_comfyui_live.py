"""Remote ComfyUI: the progress socket (loopback servers) and what its messages mean."""
from __future__ import annotations

import http.server
import json
import logging
import threading
import warnings

import pytest
from remote_comfyui_fakes import BAD_LOCATIONS, SECRET_HOST, redirect_server
from websockets.sync.server import serve

from backend.remote_comfyui import live
from backend.remote_comfyui.live import SocketClosed, SocketIdle

OURS = "0f8fad5b-d9cb-469f-a165-70867728950e"
OTHER = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
STAGES = {"135": "Loading models", "153": "Sampling", "133": "Decoding video"}


def ws_server(handler):
    server = serve(handler, "127.0.0.1", 0)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, server.socket.getsockname()[1]


# === socket =================================================================

def test_socket_reads_text_and_binary_then_reports_idle_and_closed():
    done = threading.Event()

    def handler(ws):
        ws.send("hello")
        ws.send(b"preview")
        done.wait(5)

    server, port = ws_server(handler)
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error")
            sock = live.connect(f"ws://127.0.0.1:{port}/ws?clientId=abc")
            assert sock.recv(5) == "hello"
            assert sock.recv(5) == b"preview"
            with pytest.raises(SocketIdle):
                sock.recv(0.05)
            done.set()
            with pytest.raises(SocketClosed):
                sock.recv(5)
            sock.close()
            sock.close()
    finally:
        done.set()
        server.shutdown()


def test_socket_never_follows_a_redirect():
    hits = []

    def target(ws):
        hits.append(1)

    server, target_port = ws_server(target)

    class Redirect(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 - http.server hook
            self.send_response(302)
            self.send_header("Location", f"ws://127.0.0.1:{target_port}/ws")
            self.end_headers()

        def log_message(self, *args):
            pass

    front = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Redirect)
    threading.Thread(target=front.serve_forever, daemon=True).start()
    try:
        with pytest.raises(SocketClosed) as err:
            live.connect(f"ws://127.0.0.1:{front.server_port}/ws")
        assert hits == [] and err.value.__cause__ is None and "127.0.0.1" not in str(err.value)
    finally:
        front.shutdown()
        front.server_close()
        server.shutdown()


@pytest.mark.parametrize("location", BAD_LOCATIONS)
def test_socket_never_shows_where_a_redirect_goes(location, caplog, capfd):
    caplog.set_level(logging.DEBUG)
    with redirect_server(302, location) as (base, seen):
        with pytest.raises(SocketClosed) as err:
            live.connect(base.replace("http", "ws", 1) + "/ws")
    assert seen == ["/ws"] and str(err.value) == "" and err.value.__suppress_context__
    for text in (caplog.text, *capfd.readouterr()):
        assert SECRET_HOST not in text


def test_socket_ignores_proxies_and_logs_nothing(monkeypatch, caplog):
    for name in ("http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"):
        monkeypatch.setenv(name, "http://127.0.0.1:1")
    caplog.set_level(logging.DEBUG)
    server, port = ws_server(lambda ws: ws.send("hi"))
    try:
        sock = live.connect(f"ws://127.0.0.1:{port}/ws?clientId=secret-client")
        assert sock.recv(5) == "hi"
        sock.close()
    finally:
        server.shutdown()
    ours = [r for r in caplog.records if r.name != "websockets.server"]
    assert not any("secret-client" in r.getMessage() for r in ours)


def test_socket_closes_on_an_oversized_message(monkeypatch):
    monkeypatch.setattr(live, "MAX_MESSAGE_BYTES", 100)

    def handler(ws):
        ws.send("x" * 101)
        try:
            ws.recv(timeout=5)
        except Exception:  # noqa: BLE001 - the client closed the connection
            pass

    server, port = ws_server(handler)
    try:
        sock = live.connect(f"ws://127.0.0.1:{port}/ws")
        with pytest.raises(SocketClosed):
            sock.recv(5)
        sock.close()
    finally:
        server.shutdown()


def test_socket_gives_up_opening_after_the_time_limit(monkeypatch):
    import socket as socketlib

    monkeypatch.setattr(live, "OPEN_TIMEOUT_S", 0.2)
    silent = socketlib.create_server(("127.0.0.1", 0))
    try:
        with pytest.raises(SocketClosed):
            live.connect(f"ws://127.0.0.1:{silent.getsockname()[1]}/ws")
    finally:
        silent.close()


# === messages ===============================================================

def state(nodes, prompt_id=OURS):
    return json.dumps({"type": "progress_state", "data": {"prompt_id": prompt_id, "nodes": nodes}})


def running(value=0, total=1, **extra):
    return {"value": value, "max": total, "state": "running", **extra}


def executing(node, prompt_id=OURS, **extra):
    return json.dumps({"type": "executing", "data": {"node": node, "prompt_id": prompt_id, **extra}})


def step(stage, value=None, total=None):
    return live.Step(stage, value, total)


@pytest.mark.parametrize("message,expected", [
    (executing("135"), step("Loading models")),
    (executing("9.0.1", display_node="153"), step("Sampling")),
    (state({"153": running(4, 8)}), step("Sampling", 4, 8)),
    (state({"153": running(4.0, 8.0)}), step("Sampling", 4, 8)),
    (state({"153": running()}), step("Sampling")),  # 0 of 1 is ComfyUI's "no count"
    (state({"9.0.1": running(2, 4, display_node_id="153")}), step("Sampling", 2, 4)),
    (state({"135": {**running(1, 1), "state": "finished"}, "153": running(1, 8)}), step("Sampling", 1, 8)),
    (state({"153": running(1.5, 8)}), step("Sampling")),
    (state({"153": running(9, 8)}), step("Sampling")),
    (state({"153": running(-1, 8)}), step("Sampling")),
    (state({"153": running(True, 8)}), step("Sampling")),
    (state({"153": running("4", "8")}), step("Sampling")),
    (state({"153": running(4, 10**400)}), step("Sampling")),
])
def test_reads_the_stage_and_its_count(message, expected):
    assert live.Reader(OURS, STAGES).read(message) == expected


@pytest.mark.parametrize("message", [
    b"\x00\x00\x00\x01binary", "", "not json", "[]", "null", "5", "[" * 200_000, "{}",
    json.dumps({"type": ["executing"], "data": {}}),
    json.dumps({"type": "status", "data": {"status": {}}}),
    json.dumps({"type": "executing", "data": None}),
    json.dumps({"type": "executing", "data": {"node": "153"}}),  # no prompt id: may be another job
    executing("153", OTHER), executing("999"), executing(["153"]), executing({}),
    state({"153": running(4, 8)}, OTHER),
    state({"999": running(4, 8)}), state([]), state({"153": None}), state({"153": {"state": []}}),
    state({"153": running(4, 8) | {"state": "pending"}}),
    json.dumps({"type": "execution_success", "data": {"prompt_id": OTHER}}),
])
def test_ignores_everything_else(message):
    assert live.Reader(OURS, STAGES).read(message) is None


@pytest.mark.parametrize("message", [
    executing(None),
    *[json.dumps({"type": t, "data": {"prompt_id": OURS}})
      for t in ("execution_success", "execution_error", "execution_interrupted")],
])
def test_an_end_message_only_asks_for_a_check(message):
    assert live.Reader(OURS, STAGES).read(message) is live.CHECK_NOW


def test_a_late_message_never_goes_back():
    reader = live.Reader(OURS, STAGES)
    assert reader.read(state({"135": running()})) == step("Loading models")
    assert reader.read(state({"135": running(1, 1) | {"state": "finished"},
                              "153": running(5, 8)})) == step("Sampling", 5, 8)
    assert reader.read(executing("135")) is None                    # that node has finished
    assert reader.read(state({"153": running(3, 8)})) is None       # an older count
    assert reader.read(executing("153")) is None                    # no news
    assert reader.read(state({"153": running(6, 8)})) == step("Sampling", 6, 8)
    assert reader.read(state({"153": running(0, 8)})) == step("Sampling", 0, 8)  # a new pass


def test_step_text_and_fraction():
    assert (step("Sampling", 4, 8).message, step("Sampling", 4, 8).fraction) == ("Sampling 4/8", 0.5)
    assert (step("Sampling").message, step("Sampling").fraction) == ("Sampling", None)


# === throttled writes =======================================================

class Clock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


def writer():
    clock = Clock()
    written = []
    return live.Throttle(lambda s: written.append((round(clock.now, 3), s.message)), clock), clock, written


def test_writes_at_most_twice_a_second_and_always_the_last_of_each_stage():
    throttle, clock, written = writer()
    for value in range(9):
        throttle.put(step("Sampling", value, 8))
        throttle.flush()
        clock.now += 0.01
    throttle.put(step("Decoding video"))
    throttle.put(step("Saving video"))
    throttle.drain(clock.sleep)
    assert [m for _, m in written] == ["Sampling 0/8", "Sampling 8/8", "Decoding video", "Saving video"]
    times = [t for t, _ in written]
    assert all(b - a >= 0.5 for a, b in zip(times, times[1:], strict=False))


def test_the_same_text_is_written_once():
    throttle, clock, written = writer()
    for _ in range(3):
        throttle.put(step("Sampling"))
        throttle.drain(clock.sleep)
    assert [m for _, m in written] == ["Sampling"]


def test_a_stage_that_comes_back_is_written_again():
    throttle, clock, written = writer()
    for stage in ("Sampling", "Decoding video", "Sampling"):
        throttle.put(step(stage))
    throttle.drain(clock.sleep)
    assert [m for _, m in written] == ["Sampling", "Decoding video", "Sampling"]
