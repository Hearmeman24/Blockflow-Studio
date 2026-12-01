"""Remote ComfyUI: the pod URL check, its storage, and the two state machines."""
from __future__ import annotations

import hashlib
import itertools

import pytest

from backend import settings_store, statuses
from backend.remote_comfyui import connection, states
from backend.remote_comfyui.states import ConnectionEvent, InvalidTransition, ReadinessEvent
from backend.statuses import RemoteConnectionStatus, RemoteReadinessStatus

POD = "abc123def456gh"
ORIGIN = f"https://{POD}-8188.proxy.runpod.net"


@pytest.fixture(autouse=True)
def db(tmp_path, monkeypatch):
    monkeypatch.setattr(settings_store, "DB_PATH", tmp_path / "settings.db")
    settings_store.init_db()


# === URL ====================================================================

@pytest.mark.parametrize("raw", [ORIGIN, ORIGIN + "/", f"  {ORIGIN}\n"])
def test_accepts_the_pod_url_and_stores_its_origin(raw):
    pod = connection.save(raw)
    assert pod.origin == ORIGIN
    assert settings_store.get_app_pref(settings_store.REMOTE_COMFYUI_CONNECTION_PREF) == ORIGIN


@pytest.mark.parametrize("raw", [
    "",
    "   ",
    ORIGIN.replace("https", "http"),
    ORIGIN.replace("https", "wss"),
    ORIGIN.removeprefix("https://"),
    ORIGIN.removeprefix("https:"),
    f"https://{POD}-8188.proxy.runpod.net.evil.com",
    f"https://evil.com/{POD}-8188.proxy.runpod.net",
    f"https://{POD}-8188.proxyXrunpod.net",
    f"https://{POD}-8188xproxy.runpod.net",
    f"https://x.{POD}-8188.proxy.runpod.net",
    f"https://{POD}.proxy.runpod.net",
    "https://-8188.proxy.runpod.net",
    "https://proxy.runpod.net",
    f"https://{POD}-0.proxy.runpod.net",
    f"https://{POD}-08188.proxy.runpod.net",
    f"https://{POD}-65536.proxy.runpod.net",
    f"https://{POD}-8188.proxy.runpod.net.",
    f"https://user@{POD}-8188.proxy.runpod.net",
    f"https://user:pw@{POD}-8188.proxy.runpod.net",
    f"https://{POD}-8188.proxy.runpod.net@evil.com",
    ORIGIN + ":443",
    ORIGIN + ":8188/",
    ORIGIN + "/view",
    ORIGIN + "//",
    ORIGIN + "/..",
    ORIGIN + "\\@evil.com",
    ORIGIN + "?token=1",
    ORIGIN + "/?",
    ORIGIN + "#x",
    ORIGIN + "/#",
    ORIGIN.upper(),
    ORIGIN.replace("abc", "ABC"),
    ORIGIN.replace("runpod", "RunPod"),
    ORIGIN.replace("a", "а", 1),          # Cyrillic a
    ORIGIN.replace("8188", "８188"),       # full-width 8
    ORIGIN.replace("8188", "٨188"),       # Arabic-Indic digit
    ORIGIN.replace(".proxy", "。proxy"),   # ideographic full stop
    ORIGIN.replace("-8188", " -8188"),
    ORIGIN.replace("-8188", "\n-8188"),
    ORIGIN.replace("-8188", "\t-8188"),
    ORIGIN + " ",
    ORIGIN + "\x00",
    f"https://{'a' * 5000}-8188.proxy.runpod.net",
])
def test_refuses_anything_else_without_repeating_it(raw):
    connection.save(ORIGIN)
    with pytest.raises(connection.InvalidPodUrl) as err:
        connection.save(raw)
    assert str(err.value) == connection.URL_HELP
    assert err.value.__cause__ is None
    assert connection.load().pod.origin == ORIGIN  # the saved one is untouched


@pytest.mark.parametrize("port", [1, 65535])
def test_accepts_the_port_boundaries(port):
    assert connection.parse_origin(f"https://{POD}-{port}.proxy.runpod.net").port == port


def test_the_label_is_masked_and_nothing_prints_the_url():
    pod = connection.parse_origin(ORIGIN)
    assert pod.label == "RunPod …56gh, port 8188"
    for text in (repr(pod), str(pod), repr(connection.save(ORIGIN)), repr(connection.load())):
        assert POD not in text and "proxy.runpod.net" not in text


def test_a_short_pod_id_is_masked_completely():
    assert connection.parse_origin("https://abc-8188.proxy.runpod.net").label == "RunPod, port 8188"


def test_fingerprint_is_the_sha256_of_the_origin():
    assert connection.parse_origin(ORIGIN).fingerprint == hashlib.sha256(ORIGIN.encode()).hexdigest()


def test_the_key_changes_exactly_when_the_address_does():
    pod = connection.parse_origin(ORIGIN)
    assert pod.key == hashlib.sha256(ORIGIN.encode()).hexdigest()[:32]
    assert connection.save(ORIGIN + "/").key == connection.load().pod.key == pod.key  # saved again, not changed
    others = [ORIGIN.replace("8188", "8189"), ORIGIN.replace("abc", "abd")]
    assert len({pod.key, *(connection.parse_origin(o).key for o in others)}) == 3


# === storage ================================================================

def test_load_save_and_clear():
    assert connection.load() == connection.Connection(RemoteConnectionStatus.NOT_CONFIGURED, None)
    assert connection.public(connection.load()) == {"status": "not_configured", "configured": False, "label": None,
                                                         "key": None}
    connection.save(ORIGIN)
    loaded = connection.load()
    assert loaded.status is RemoteConnectionStatus.CONFIGURED and loaded.pod.origin == ORIGIN
    assert connection.public(loaded) == {"status": "configured", "configured": True,
                                         "label": "RunPod …56gh, port 8188", "key": loaded.pod.key}
    connection.clear()
    assert connection.load().status is RemoteConnectionStatus.NOT_CONFIGURED
    assert settings_store.get_app_pref(settings_store.REMOTE_COMFYUI_CONNECTION_PREF) == ""


@pytest.mark.parametrize("stored", [
    "https://evil.example", " ", ORIGIN + "/", f" {ORIGIN}", ORIGIN.upper(), ORIGIN + ".evil.com",
])
def test_an_invalid_stored_value_is_its_own_state_is_never_used_and_can_be_replaced(stored):
    settings_store.set_app_pref(settings_store.REMOTE_COMFYUI_CONNECTION_PREF, stored)
    loaded = connection.load()
    assert loaded == connection.Connection(RemoteConnectionStatus.INVALID, None)
    assert connection.public(loaded) == {"status": "invalid", "configured": False, "label": None, "key": None}
    connection.save(ORIGIN)
    assert connection.load().status is RemoteConnectionStatus.CONFIGURED


def test_an_invalid_stored_value_can_be_cleared():
    settings_store.set_app_pref(settings_store.REMOTE_COMFYUI_CONNECTION_PREF, "nope")
    connection.clear()
    assert connection.load().status is RemoteConnectionStatus.NOT_CONFIGURED


# === state machines =========================================================

C, CE = RemoteConnectionStatus, ConnectionEvent
CONNECTION = {
    (C.NOT_CONFIGURED, CE.SAVED): C.CONFIGURED,
    (C.NOT_CONFIGURED, CE.CLEARED): C.NOT_CONFIGURED,
    (C.CONFIGURED, CE.SAVED): C.CONFIGURED,
    (C.CONFIGURED, CE.CLEARED): C.NOT_CONFIGURED,
    (C.CONFIGURED, CE.FOUND_INVALID): C.INVALID,
    (C.INVALID, CE.SAVED): C.CONFIGURED,
    (C.INVALID, CE.CLEARED): C.NOT_CONFIGURED,
    (C.INVALID, CE.FOUND_INVALID): C.INVALID,
}


@pytest.mark.parametrize("pair", list(itertools.product(C, CE)))
def test_every_connection_state_and_event(pair):
    if pair in CONNECTION:
        assert states.next_connection(*pair) is CONNECTION[pair]
    else:
        with pytest.raises(InvalidTransition):
            states.next_connection(*pair)


R, RE = RemoteReadinessStatus, ReadinessEvent
FROM_CHECKING = {
    RE.PASSED: R.READY,
    RE.FOUND_MISSING: R.MISSING,
    RE.CONNECTION_FAILED: R.CANNOT_CONNECT,
    RE.WORKFLOW_NOT_FOUND: R.UNAVAILABLE,
}


@pytest.mark.parametrize("state,event", list(itertools.product(R, RE)))
def test_every_readiness_state_and_event(state, event):
    if event is RE.STARTED:
        assert states.next_readiness(state, event) is R.CHECKING
    elif state is R.CHECKING:
        assert states.next_readiness(state, event) is FROM_CHECKING[event]
    else:
        with pytest.raises(InvalidTransition):
            states.next_readiness(state, event)


def test_both_vocabularies_are_in_the_shared_contract():
    contract = statuses.contract()
    assert contract["remote_connection_status"] == ["not_configured", "configured", "invalid"]
    assert contract["remote_readiness_status"] == ["checking", "ready", "missing", "cannot_connect", "unavailable"]
