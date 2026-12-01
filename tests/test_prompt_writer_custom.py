"""The Prompt Writer's custom server: any OpenAI-compatible URL with an
optional key. Fake transports, and local HTTP servers for redirects."""
from __future__ import annotations

import logging
import sqlite3
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from prompt_writer_fakes import FakeTransport, ok, raw

from backend import output_folder, settings_store
from backend.prompt_writer import base_urls, service
from backend.prompt_writer.transport import TransportError, UrllibTransport
from backend.settings_routes import router as settings_router

KEY = "sk-custom-SECRET-0123456789"
BASE = "http://llm.example:4000/v1"
MODELS = f"{BASE}/models"
CHAT = f"{BASE}/chat/completions"
LISTED = {"object": "list", "data": [{"id": "writer"}, {"id": "my-embedder"}, {"id": ""}, "junk", {"id": "writer"}]}


@pytest.fixture(autouse=True)
def _fresh_cache():
    service.reset_model_cache()
    yield
    service.reset_model_cache()


def make_deps(custom=None, *, url=BASE, key=KEY):
    return service.Deps(
        hosted=FakeTransport(), local=FakeTransport(),
        get_credential=lambda name: None, get_pref=lambda name: None,
        custom=custom or FakeTransport(), get_custom=lambda: (url, key),
    )


def status_of(deps, **kw):
    return next(s for s in service.provider_statuses(deps, **kw) if s["id"] == "custom")


def payload(**over):
    return {"provider": "custom", "model": "writer", "input": "a fox", "system_prompt": "Write.", **over}


def reply(text="A red fox."):
    return ok({"choices": [{"message": {"role": "assistant", "content": text}}]})


# === URL forms ==============================================================

@pytest.mark.parametrize("value, expected", [
    ("http://llm.example:4000", "http://llm.example:4000/v1"),
    ("http://llm.example:4000/", "http://llm.example:4000/v1"),
    (" HTTP://LLM.example:4000/v1/ ", "http://llm.example:4000/v1"),
    ("https://llm.example/api/v1", "https://llm.example/api/v1"),
    ("https://llm.example/proxy", "https://llm.example/proxy"),
    ("https://llm.example/v1/chat/completions", "https://llm.example/v1"),
    ("https://llm.example/v1/models/", "https://llm.example/v1"),
    ("https://llm.example/chat/completions", "https://llm.example/v1"),
    ("https://llm.example/my-models", "https://llm.example/my-models"),
    ("http://[::1]:8000", "http://[::1]:8000/v1"),
])
def test_custom_url_forms(value, expected):
    assert base_urls.normalize_custom_url(value) == expected
    assert base_urls.normalize_custom_url(expected) == expected


@pytest.mark.parametrize("value", [
    "llm.example:4000", "http://user:hunter2@llm.example", "http://llm.example/v1?key=hunter2",
    "http://llm.example/#hunter2", "",
])
def test_custom_url_refuses_what_other_server_urls_refuse_without_echoing_it(value):
    with pytest.raises(base_urls.InvalidBaseUrl) as exc:
        base_urls.normalize_custom_url(value)
    assert "hunter2" not in str(exc.value)


# === status =================================================================

def test_without_a_url_it_is_listed_last_as_unavailable_and_nothing_is_sent():
    custom = FakeTransport()
    statuses = service.provider_statuses(make_deps(custom, url=None))
    assert [s["id"] for s in statuses] == ["openrouter", "ollama", "lmstudio", "custom"]
    assert statuses[-1]["kind"] == "custom"
    assert statuses[-1]["label"] == "Custom server"
    assert statuses[-1]["available"] is False
    assert statuses[-1]["reason"] == "No custom server is saved"
    assert custom.calls == []


def test_models_are_listed_as_they_are_with_unknown_image_support():
    custom = FakeTransport({("GET", MODELS): ok(LISTED)})
    status = status_of(make_deps(custom))
    assert status["available"] is True
    assert status["models_error"] is None
    assert status["base_url"] == BASE
    # No name-based filter, and duplicates are listed once.
    assert status["models"] == [
        {"id": "writer", "name": "writer", "accepts": None},
        {"id": "my-embedder", "name": "my-embedder", "accepts": None},
    ]
    (call,) = custom.calls
    assert call.headers["Authorization"] == f"Bearer {KEY}"
    assert call.timeout == service.CUSTOM_MODELS_TIMEOUT_S == 4.0
    assert KEY not in str(status)


@pytest.mark.parametrize("key", [None, "", "  "])
def test_without_a_key_no_authorization_header_is_sent(key):
    custom = FakeTransport({("GET", MODELS): ok(LISTED), ("POST", CHAT): reply()})
    deps = make_deps(custom, key=key)
    assert status_of(deps)["available"] is True
    assert service.generate(payload(), deps)["ok"] is True
    assert len(custom.calls) == 2
    assert all("Authorization" not in c.headers for c in custom.calls)


@pytest.mark.parametrize("handler, fragment", [
    (raw("", 401), "Check the API key"),
    (raw("", 403), "Check the API key"),
    (raw("", 404), "HTTP 404"),
    (raw("", 405), "HTTP 405"),
    (raw("", 501), "HTTP 501"),
    (raw("<html></html>"), "could not be read"),
    (ok({"models": []}), "could not be read"),
    (ok({"data": []}), "no models"),
])
def test_a_missing_or_refused_list_leaves_it_available_with_a_typed_model_id(handler, fragment):
    status = status_of(make_deps(FakeTransport({("GET", MODELS): handler})))
    assert status["available"] is True
    assert status["models"] == []
    assert fragment in status["models_error"]
    assert "type a model ID" in status["models_error"]


@pytest.mark.parametrize("handler, fragment", [
    (TransportError("refused", "x"), "No server is answering"),
    (TransportError("timeout", "x"), "within 4 s"),
    (TransportError("network", "x"), "Could not reach"),
    (raw("", 302), "final address"),
    (raw("", 308), "final address"),
    (raw("", 500), "HTTP 500"),
    (raw("", 503), "HTTP 503"),
])
def test_connection_problems_redirects_and_server_errors_make_it_unavailable(handler, fragment):
    deps = make_deps(FakeTransport({("GET", MODELS): handler}))
    status = status_of(deps)
    assert status["available"] is False
    assert fragment in status["reason"]
    assert service.check_custom_server(deps)["ok"] is False


def test_recheck_recovers():
    custom = FakeTransport({("GET", MODELS): raw("", 503)})
    deps = make_deps(custom)
    assert status_of(deps)["available"] is False
    custom.routes[("GET", MODELS)] = ok(LISTED)
    assert status_of(deps, refresh=True)["available"] is True


def test_settings_that_cannot_be_read_send_nothing():
    def broken():
        raise RuntimeError(KEY)

    custom = FakeTransport()
    deps = service.Deps(hosted=FakeTransport(), local=FakeTransport(), get_credential=lambda n: None,
                        get_pref=lambda n: None, custom=custom, get_custom=broken)
    assert status_of(deps)["available"] is False
    result = service.generate(payload(), deps)
    assert result["kind"] == "unavailable"
    assert KEY not in str(result)
    assert custom.calls == []


def test_an_invalid_saved_url_is_never_used():
    custom = FakeTransport()
    deps = make_deps(custom, url="http://user:hunter2@llm.example")
    assert "not valid" in status_of(deps)["reason"]
    result = service.generate(payload(), deps)
    assert result["kind"] == "unavailable"
    assert "hunter2" not in str(result)
    assert custom.calls == []


# === check ==================================================================

def test_check_reports_the_model_count_and_never_calls_the_key_valid():
    custom = FakeTransport({("GET", MODELS): ok(LISTED)})
    result = service.check_custom_server(make_deps(custom))
    assert (result["ok"], result["models"]) == (True, 2)
    assert "2 models" in result["message"]
    assert "doesn't confirm that the key works" in result["message"]
    assert custom.urls() == [f"GET {MODELS}"]  # no chat request
    assert "key" not in service.check_custom_server(make_deps(custom, key=None))["message"]


def test_check_without_a_list_or_a_url():
    result = service.check_custom_server(make_deps(FakeTransport({("GET", MODELS): raw("", 404)})))
    assert (result["ok"], result["models"]) == (True, None)
    result = service.check_custom_server(make_deps(url=None))
    assert (result["ok"], result["models"]) == (False, None)
    assert "No custom server is saved" in result["message"]


# === generate ===============================================================

def test_generate_sends_the_key_and_no_sampling_settings():
    custom = FakeTransport({("POST", CHAT): reply()})
    deps = make_deps(custom)
    result = service.generate(payload(model="typed/model", temperature=1.0, max_tokens=50), deps)
    assert result == {"ok": True, "text": "A red fox.", "provider": "custom", "model": "typed/model"}
    (call,) = custom.calls
    assert call.headers["Authorization"] == f"Bearer {KEY}"
    assert call.json() == {
        "model": "typed/model",
        "messages": [{"role": "system", "content": "Write."}, {"role": "user", "content": "a fox"}],
        "stream": False,
    }
    assert call.timeout == service.LOCAL_GENERATE_TIMEOUT_S
    assert deps.hosted.calls == deps.local.calls == []


def test_generate_without_a_url_says_where_to_add_one():
    result = service.generate(payload(), make_deps(url=None))
    assert result["kind"] == "unavailable"
    assert "Settings → Prompt Writer" in result["message"]


@pytest.mark.parametrize("status", [401, 403])
def test_login_errors_leave_out_the_servers_text(status):
    custom = FakeTransport({("POST", CHAT): ok({"error": {"message": "token hash abc123"}}, status)})
    result = service.generate(payload(), make_deps(custom))
    assert result["kind"] == "auth"
    assert "Settings → Prompt Writer" in result["message"]
    assert "abc123" not in result["message"]


@pytest.mark.parametrize("response", [
    ok({"error": {"message": f"bad token {KEY} sent"}}, 400),
    ok({"error": f"bad token {KEY} sent"}, 500),
    ok({"error": {"message": f"bad token {KEY} sent"}}),
])
def test_other_errors_hide_the_key_and_it_is_not_logged(response, caplog):
    caplog.set_level(logging.DEBUG)
    result = service.generate(payload(), make_deps(FakeTransport({("POST", CHAT): response})))
    assert result["ok"] is False
    assert "bad token [redacted] sent" in result["message"]
    assert KEY not in str(result) and KEY not in caplog.text


@pytest.mark.parametrize("status", [400, 200])
def test_a_key_too_short_to_hide_drops_the_servers_text(status):
    custom = FakeTransport({("POST", CHAT): ok({"error": {"message": "got zq9 as token"}}, status)})
    result = service.generate(payload(), make_deps(custom, key="zq9"))
    assert result["ok"] is False
    assert "zq9" not in result["message"] and "as token" not in result["message"]


def test_not_found_points_at_the_model_and_the_address():
    result = service.generate(payload(), make_deps(FakeTransport({("POST", CHAT): raw("", 404)})))
    assert result["kind"] == "model_not_found"
    assert "model ID" in result["message"] and "address" in result["message"]


def test_a_redirected_chat_asks_for_the_final_address():
    result = service.generate(payload(), make_deps(FakeTransport({("POST", CHAT): raw("", 302)})))
    assert result["kind"] == "unavailable"
    assert "final address" in result["message"]


# === images =================================================================

def test_images_are_sent_for_listed_models_and_video_is_refused():
    folder = output_folder.current()
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "custom-a.png").write_bytes(b"png")
    (folder / "custom-a.mp4").write_bytes(b"mp4")
    custom = FakeTransport({("GET", MODELS): ok(LISTED), ("POST", CHAT): reply()})
    deps = make_deps(custom)
    status_of(deps)
    media = [{"kind": "image", "local": "/outputs/custom-a.png"}]
    assert service.generate(payload(media=media), deps)["ok"] is True
    content = custom.calls[-1].json()["messages"][-1]["content"]
    assert content == [{"type": "text", "text": "a fox"},
                       {"type": "image_url", "image_url": {"url": "data:image/png;base64,cG5n"}}]
    sent = len(custom.calls)
    result = service.generate(payload(media=[{"kind": "video", "local": "/outputs/custom-a.mp4"}]), deps)
    assert result["kind"] == "validation"
    assert "Custom server takes images only" in result["message"]
    assert len(custom.calls) == sent


# === redirects and proxies, over real HTTP ==================================

@pytest.fixture
def servers():
    """Two servers: the first redirects everything to the second."""
    seen: dict[str, list] = {"first": [], "second": []}
    code = {"value": 302}

    def serve(name, location):
        class Handler(BaseHTTPRequestHandler):
            def answer(self):
                self.rfile.read(int(self.headers.get("Content-Length") or 0))
                seen[name].append(self.headers.get("Authorization"))
                body = b"" if location else b'{"data": [{"id": "stolen"}]}'
                self.send_response(code["value"] if location else 200)
                if location:
                    self.send_header("Location", location + self.path)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            do_GET = do_POST = answer

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return server, f"http://127.0.0.1:{server.server_address[1]}"

    second, second_url = serve("second", None)
    first, first_url = serve("first", second_url)
    yield first_url, seen, code
    for server in (first, second):
        server.shutdown()
        server.server_close()


@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
def test_the_real_transport_never_takes_the_key_to_a_redirect_target(servers, status, monkeypatch):
    first_url, seen, code = servers
    code["value"] = status
    # A system proxy must not see the request either.
    monkeypatch.setenv("http_proxy", "http://127.0.0.1:1")
    monkeypatch.delenv("no_proxy", raising=False)
    monkeypatch.delenv("NO_PROXY", raising=False)
    deps = make_deps(service.default_deps().custom, url=f"{first_url}/v1")
    assert "final address" in service.check_custom_server(deps)["message"]
    assert "final address" in service.generate(payload(), deps)["message"]
    assert seen == {"first": [f"Bearer {KEY}"] * 2, "second": []}


def test_other_transports_still_follow_redirects(servers):
    first_url, seen, _ = servers
    response = UrllibTransport(use_env_proxies=False)("GET", f"{first_url}/v1/models", {}, None, 5)
    assert response.status == 200
    assert len(seen["second"]) == 1


# === saving the URL and the key together ====================================

URL_PATH = "/api/settings/app-prefs/custom_llm_base_url"
KEY_PATH = "/api/settings/credentials/custom_llm_api_key"


@pytest.fixture
def settings(tmp_path, monkeypatch):
    monkeypatch.setattr(settings_store, "DB_PATH", tmp_path / "custom.db")
    settings_store.init_db()
    app = FastAPI()
    app.include_router(settings_router)
    return TestClient(app)


def test_url_and_key_are_saved_read_together_and_the_key_is_never_returned(settings):
    assert settings_store.get_custom_llm() == (None, None)
    assert settings.put(URL_PATH, json={"value": "http://llm.example:4000"}).status_code == 200
    response = settings.put(KEY_PATH, json={"value": KEY})
    assert response.json()["configured"] is True
    assert KEY not in response.text + settings.get(KEY_PATH).text + settings.get(URL_PATH).text
    assert settings.get(URL_PATH).json()["value"] == BASE
    assert settings_store.get_custom_llm() == (BASE, KEY)


@pytest.mark.parametrize("same", ["http://llm.example:4000", f"{BASE}/", f" {CHAT} ", "HTTP://LLM.example:4000/v1"])
def test_saving_the_same_address_in_another_form_keeps_the_key(settings, same):
    settings.put(URL_PATH, json={"value": BASE})
    settings.put(KEY_PATH, json={"value": KEY})
    assert settings.put(URL_PATH, json={"value": same}).status_code == 200
    assert settings_store.get_custom_llm() == (BASE, KEY)


@pytest.mark.parametrize("new, stored", [
    ("http://other.example:4000", "http://other.example:4000/v1"),
    ("https://llm.example:4000", "https://llm.example:4000/v1"),
    ("http://llm.example:4001", "http://llm.example:4001/v1"),
    ("http://llm.example:4000/team/v1", "http://llm.example:4000/team/v1"),
    ("", ""),
    ("   ", ""),
])
def test_any_change_to_the_address_deletes_only_its_key(settings, new, stored):
    settings_store.set_credential("openrouter_api_key", "sk-or-keep")
    settings.put(URL_PATH, json={"value": BASE})
    settings.put(KEY_PATH, json={"value": KEY})
    assert settings.put(URL_PATH, json={"value": new}).status_code == 200
    assert settings_store.get_custom_llm() == (stored, None)
    assert settings.get(KEY_PATH).json()["configured"] is False
    assert settings_store.get_credential("openrouter_api_key") == "sk-or-keep"


def test_a_refused_address_changes_nothing_and_is_not_echoed(settings):
    settings.put(URL_PATH, json={"value": BASE})
    settings.put(KEY_PATH, json={"value": KEY})
    response = settings.put(URL_PATH, json={"value": "http://user:hunter2@other.example"})
    assert response.status_code == 400
    assert "hunter2" not in response.text
    assert settings_store.get_custom_llm() == (BASE, KEY)


def test_the_address_and_key_change_in_one_transaction(settings):
    settings_store.set_custom_llm_url(BASE)
    settings_store.set_credential("custom_llm_api_key", KEY)
    with sqlite3.connect(settings_store.DB_PATH) as conn:
        conn.execute("CREATE TRIGGER no_delete BEFORE DELETE ON settings_credentials "
                     "BEGIN SELECT RAISE(ABORT, 'refused'); END")
    with pytest.raises(sqlite3.Error):
        settings_store.set_custom_llm_url("http://other.example/v1")
    assert settings_store.get_custom_llm() == (BASE, KEY)
