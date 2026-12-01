"""Remote ComfyUI: the bounded HTTP transport (against a loopback server) and the client."""
from __future__ import annotations

import http.server
import json
import logging
import threading
import time

import pytest
from remote_comfyui_fakes import BAD_LOCATIONS, SECRET_HOST, redirect_server

from backend.remote_comfyui.client import HttpResponse, HttpTransport, PodClient, PodError, StatusError
from backend.remote_comfyui.connection import parse_origin
from backend.remote_comfyui.discovery import in_parallel

ORIGIN = "https://abc123def456gh-8188.proxy.runpod.net"
STATS = {"system": {"comfyui_version": "0.46.0"}, "devices": []}


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802 - http.server hook
        self.server.seen.append(self.path)
        if self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location", "/ok")
            self.end_headers()
        elif self.path == "/slow":
            time.sleep(0.6)
        elif self.path == "/drip":
            self.send_response(200)
            self.end_headers()
            try:
                for _ in range(40):
                    self.wfile.write(b"x")
                    self.wfile.flush()
                    time.sleep(0.05)
            except OSError:
                pass
        else:
            body = b"x" * (2000 if self.path == "/big" else 10)
            self.send_response(404 if self.path == "/missing" else 200)
            self.end_headers()
            self.wfile.write(body)

    def log_message(self, *args):
        pass


@pytest.fixture
def server():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    srv.seen = []
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    yield srv
    srv.shutdown()
    srv.server_close()


def get(server, path, *, timeout=5.0, max_bytes=1000):
    return HttpTransport()("GET", f"http://127.0.0.1:{server.server_port}{path}", {}, timeout, max_bytes)


def test_transport_returns_statuses_and_bodies(server):
    assert get(server, "/ok") == HttpResponse(200, b"x" * 10)
    assert get(server, "/missing").status == 404


def test_transport_never_follows_a_redirect(server):
    assert get(server, "/redirect").status == 302
    assert server.seen == ["/redirect"]


def test_transport_stops_reading_an_oversized_reply(server):
    with pytest.raises(PodError) as err:
        get(server, "/big")
    assert err.value.kind == "too_large"
    assert get(server, "/big", max_bytes=2000).body == b"x" * 2000


@pytest.mark.parametrize("path", ["/slow", "/drip"])
def test_transport_times_out_also_when_the_reply_trickles(server, path):
    started = time.monotonic()
    with pytest.raises(PodError) as err:
        get(server, path, timeout=0.3)
    assert err.value.kind == "timeout"
    assert time.monotonic() - started < 1.5


def test_transport_ignores_environment_proxies(server, monkeypatch):
    for name in ("http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"):
        monkeypatch.setenv(name, "http://127.0.0.1:1")
    monkeypatch.delenv("no_proxy", raising=False)
    monkeypatch.delenv("NO_PROXY", raising=False)
    assert get(server, "/ok").status == 200


def test_transport_reports_a_refused_connection_without_the_address():
    with pytest.raises(PodError) as err:
        HttpTransport()("GET", "http://127.0.0.1:1/secret", {}, 1.0, 10)
    assert err.value.kind == "unreachable"
    assert "127.0.0.1" not in str(err.value) and "secret" not in str(err.value)
    assert err.value.__cause__ is None


@pytest.mark.parametrize("location", BAD_LOCATIONS)
@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
def test_transport_never_reads_where_a_redirect_goes(status, location, caplog):
    caplog.set_level(logging.DEBUG)
    with redirect_server(status, location) as (base, seen):
        assert HttpTransport()("GET", base + "/a", {}, 5, 100) == HttpResponse(status, b"")
        assert HttpTransport()("POST", base + "/b", {"Content-Length": "4"}, 5, 100,
                               body=iter([b"bo", b"dy"])) == HttpResponse(status, b"")
        stream = HttpTransport().open(base + "/c", {}, 5)
        assert (stream.status, stream.read()) == (status, b"")
        stream.close()
    assert seen == ["/a", "/b", "/c"]
    assert SECRET_HOST not in caplog.text


def test_bytes_are_counted_while_they_are_read_and_the_count_can_stop_it(server):
    class Enough(Exception):
        pass

    counted = []

    def on_bytes(count):
        counted.append(count)
        if sum(counted) >= 3:
            raise Enough

    started = time.monotonic()
    with pytest.raises(Enough):
        HttpTransport()("GET", f"http://127.0.0.1:{server.server_port}/drip", {}, 5, 1000, on_bytes=on_bytes)
    assert 3 <= sum(counted) < 40 and time.monotonic() - started < 1.5  # the whole reply takes 2 s


class BrokenReply:
    status, headers = 200, {}

    def __init__(self, error):
        self.error = error

    def read1(self, _size):
        raise self.error

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        pass


@pytest.mark.parametrize("error", [
    ValueError(f"bad {SECRET_HOST}"),
    UnicodeEncodeError("idna", SECRET_HOST, 0, 1, f"label of {SECRET_HOST}"),
], ids=["value", "unicode"])
@pytest.mark.parametrize("where", ["request", "read"])
@pytest.mark.parametrize("use", [
    lambda t: t("GET", "http://127.0.0.1/a", {}, 5, 100),
    lambda t: t.open("http://127.0.0.1/a", {}, 5).read(),
], ids=["request", "download"])
def test_any_other_value_error_is_a_fixed_connection_error(error, where, use):
    def opened(*_args, **_kwargs):
        if where == "request":
            raise error
        return BrokenReply(error)

    transport = HttpTransport()
    transport._opener.open = opened
    with pytest.raises(PodError) as err:
        use(transport)
    assert err.value.kind == "unreachable" and SECRET_HOST not in str(err.value)
    assert err.value.__cause__ is None and err.value.__suppress_context__


def test_a_url_the_transport_cannot_use_is_a_fixed_error_too():
    for use in (lambda t: t("GET", SECRET_HOST, {}, 5, 100), lambda t: t.open(SECRET_HOST, {}, 5)):
        with pytest.raises(PodError) as err:
            use(HttpTransport())
        assert err.value.kind == "unreachable" and SECRET_HOST not in str(err.value)


# === client =================================================================

class Fake:
    def __init__(self, *replies):
        self.replies = list(replies)
        self.calls = []

    def __call__(self, method, url, headers, timeout, max_bytes):
        self.calls.append((method, url, dict(headers), timeout, max_bytes))
        reply = self.replies.pop(0)
        if isinstance(reply, BaseException):
            raise reply
        return reply


def client(*replies, **kwargs):
    fake = Fake(*replies)
    return PodClient(parse_origin(ORIGIN), fake, **kwargs), fake


def reply(value, status=200):
    return HttpResponse(status, value if isinstance(value, bytes) else json.dumps(value).encode())


def test_client_asks_only_the_saved_origin_and_bounds_every_request():
    pod, fake = client(reply([1]))
    assert pod.get_json("/queue") == [1]
    method, url, headers, timeout, max_bytes = fake.calls[0]
    assert (method, url) == ("GET", ORIGIN + "/queue")
    assert 0 < timeout <= 15 and 0 < max_bytes <= 8 * 1024 * 1024
    assert "authorization" not in {h.lower() for h in headers}


@pytest.mark.parametrize("path", ["queue", "//evil.com/x", "@evil.com", "/a b", "/é", "/a\r\nX: y", "/a#b"])
def test_client_refuses_a_path_that_could_change_the_request(path):
    pod, fake = client()
    with pytest.raises(ValueError):
        pod.get_json(path)
    assert fake.calls == []


@pytest.mark.parametrize("response,kind", [
    (reply(b"", 302), "redirect"),
    (reply(b"", 307), "redirect"),
    (reply(b"<html>" + ORIGIN.encode(), 502), "unreachable"),
    (reply(b"", 403), "unreachable"),
    (reply(b"", 404), "unreachable"),
    (reply(b"<html>" + ORIGIN.encode()), "malformed"),
    (reply(b"\xff\xfe"), "malformed"),
    (reply(b""), "malformed"),
    (reply(b"[NaN]"), "malformed"),
    (reply(b"[" * 200_000), "malformed"),
    (reply(b"9" * 10_000), "malformed"),
    (PodError("timeout"), "timeout"),
    (PodError("too_large"), "too_large"),
])
def test_client_errors_have_a_kind_and_never_show_the_url_or_the_reply(response, kind):
    pod, _ = client(response)
    with pytest.raises(PodError) as err:
        pod.get_json("/queue")
    assert err.value.kind == kind
    assert "proxy.runpod.net" not in str(err.value) and "<html>" not in str(err.value)


def test_an_http_error_is_told_apart_from_a_pod_that_cannot_be_reached():
    pod, _ = client(reply(b"", 403), PodError("unreachable"))
    with pytest.raises(StatusError) as err:
        pod.get_json("/a")
    assert (err.value.status, err.value.kind) == (403, "unreachable")
    with pytest.raises(PodError) as err:
        pod.get_json("/a")
    assert not isinstance(err.value, StatusError)


def test_replies_are_parsed_and_reduced_one_at_a_time():
    pod, _ = client(*[reply([1])] * 8)
    busy, most = [0], [0]

    def use(doc):
        busy[0] += 1
        most[0] = max(most[0], busy[0])
        time.sleep(0.01)
        busy[0] -= 1
        return doc[0]

    assert in_parallel(lambda _: pod.get_json("/a", use=use), range(8)) == [1] * 8
    assert most == [1]


def test_an_error_in_parallel_does_not_keep_the_reply_it_was_about():
    pod, _ = client(reply(b"not json"))
    with pytest.raises(PodError) as err:
        in_parallel(lambda _: pod.get_json("/a"), [1])
    assert err.value.__context__ is None  # a JSON error holds the whole text
    frames, tb = [], err.value.__traceback__
    while tb:
        frames.append(tb.tb_frame.f_code.co_name)
        tb = tb.tb_next
    assert "parse_json" not in frames and "_json" not in frames


@pytest.mark.parametrize("body", [{}, [], "ok", {"system": {}, "devices": []}, {"system": STATS["system"]},
                                  {"system": [], "devices": []}])
def test_reachable_needs_comfyuis_own_system_stats(body):
    pod, _ = client(reply(body))
    with pytest.raises(PodError) as err:
        pod.confirm_reachable()
    assert err.value.kind == "malformed"


def test_not_found_counts_only_while_comfyui_itself_answers():
    pod, fake = client(reply(b"", 404), reply(STATS))
    assert pod.get_json_or_none("/models/nope") is None
    assert [c[1] for c in fake.calls] == [ORIGIN + "/models/nope", ORIGIN + "/system_stats"]


def test_not_found_from_the_proxy_of_a_stopped_pod_is_a_connection_error():
    pod, _ = client(reply(b"", 404), reply(b"", 404))
    with pytest.raises(PodError) as err:
        pod.get_json_or_none("/models/nope")
    assert err.value.kind == "unreachable"


def test_the_client_has_one_deadline_for_a_whole_check():
    now = [100.0]
    pod, fake = client(reply([]), reply([]), budget_s=10, clock=lambda: now[0])
    pod.get_json("/a")
    now[0] += 7
    pod.get_json("/b")
    assert fake.calls[1][3] == pytest.approx(3)
    now[0] += 4
    with pytest.raises(PodError) as err:
        pod.get_json("/c")
    assert err.value.kind == "timeout" and len(fake.calls) == 2
