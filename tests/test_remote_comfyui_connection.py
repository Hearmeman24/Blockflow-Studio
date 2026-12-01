"""Remote ComfyUI: the pod URL check, its storage, and the two state machines."""
from __future__ import annotations

import contextlib
import hashlib
import itertools
import json
import threading

import pytest
from remote_comfyui_fakes import a_pod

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
    assert stored()["origin"] == connection.load().pod.origin == ORIGIN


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
    assert a_pod(f"https://{POD}-{port}.proxy.runpod.net").port == port


def test_the_label_is_masked_and_nothing_prints_the_url():
    pod = a_pod(ORIGIN)
    assert pod.label == "RunPod …56gh, port 8188"
    for text in (repr(pod), str(pod), repr(connection.save(ORIGIN)), repr(connection.load())):
        assert POD not in text and "proxy.runpod.net" not in text


def test_a_short_pod_id_is_masked_completely():
    assert a_pod("https://abc-8188.proxy.runpod.net").label == "RunPod, port 8188"


def names(pod):
    return pod.key, pod.fingerprint


def test_the_key_and_fingerprint_change_exactly_when_the_address_does():
    first = connection.save(ORIGIN)
    assert names(first) == names(connection.save(ORIGIN + "/")) == names(connection.load().pod)
    others = [connection.save(o) for o in (ORIGIN.replace("8188", "8189"), ORIGIN.replace("abc", "abd"))]
    assert len({n for pod in (first, *others) for n in names(pod)}) == 6
    connection.clear()
    assert names(connection.save(ORIGIN)) == names(first)  # its jobs can still be followed


def test_the_key_and_fingerprint_cannot_be_worked_out_from_the_address_or_each_other():
    pod = connection.save(ORIGIN)
    assert [len(n) for n in names(pod)] == [32, 64]
    assert all(set(n) <= set("0123456789abcdef") for n in names(pod))
    assert not pod.fingerprint.startswith(pod.key) and pod.key not in pod.fingerprint
    for known in (ORIGIN, ORIGIN + "/", pod.host, POD, pod.fingerprint, pod.key):
        unkeyed = hashlib.sha256(known.encode()).hexdigest()
        assert pod.fingerprint != unkeyed and pod.key not in unkeyed


def test_two_installations_give_the_same_address_different_names(tmp_path, monkeypatch):
    first = connection.save(ORIGIN)
    monkeypatch.setattr(settings_store, "DB_PATH", tmp_path / "other.db")
    settings_store.init_db()
    second = connection.save(ORIGIN)
    assert first.origin == second.origin and not set(names(first)) & set(names(second))
    assert len({*names(first), *names(second)}) == 4


def stored():
    return json.loads(settings_store.get_app_pref(settings_store.REMOTE_COMFYUI_CONNECTION_PREF))


def test_the_address_and_the_secret_are_one_private_value():
    connection.save(ORIGIN)
    first = stored()
    assert set(first) == {"secret", "origin"} and first["origin"] == ORIGIN
    assert len(bytes.fromhex(first["secret"])) == 32 and first["secret"] == first["secret"].lower()
    connection.save(ORIGIN.replace("8188", "8189"))
    assert stored() == {"secret": first["secret"], "origin": ORIGIN.replace("8188", "8189")}
    connection.clear()
    assert stored() == {"secret": first["secret"], "origin": None}
    assert connection.load().status is RemoteConnectionStatus.NOT_CONFIGURED
    with pytest.raises(connection.InvalidPodUrl):
        connection.save("nope")
    assert stored() == {"secret": first["secret"], "origin": None}
    for text in (repr(connection.save(ORIGIN)), repr(connection.load()), str(connection.public(connection.load()))):
        assert first["secret"][:16] not in text and repr(bytes.fromhex(first["secret"]))[2:-1] not in text


@pytest.mark.parametrize("other_process", [False, True])
def test_simultaneous_first_saves_and_clears_keep_one_secret(monkeypatch, other_process):
    if other_process:  # which the lock in this one does not stop
        monkeypatch.setattr(settings_store, "_lock", contextlib.nullcontext())
    start = threading.Barrier(12)
    found, errors = [], []

    def work(i):
        try:
            start.wait(5)
            for _ in range(5):
                if i % 3 == 0:
                    connection.clear()
                else:
                    found.append(names(connection.save(ORIGIN)))
        except Exception as err:  # noqa: BLE001 - reported below
            errors.append(repr(err))

    threads = [threading.Thread(target=work, args=(i,)) for i in range(12)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(30)
    assert errors == [] and len(found) == 40 and len(set(found)) == 1
    assert set(stored()) == {"secret", "origin"}
    assert names(connection.save(ORIGIN)) == found[0]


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
    assert stored()["origin"] is None


OLD = "ab" * 32


def value(**changes):
    return json.dumps({"secret": OLD, "origin": ORIGIN, **changes})


def test_the_value_the_bad_ones_are_made_from_is_good():
    settings_store.set_app_pref(settings_store.REMOTE_COMFYUI_CONNECTION_PREF, value())
    assert connection.load().pod.secret.hex() == OLD


@pytest.mark.parametrize("bad", [
    ORIGIN,  # a plain URL, from before there was a secret
    "https://evil.example", "", " ", "null", "[]", "{}", "5", "{", "[" * 200_000, value(extra=1),
    json.dumps({"secret": OLD}), json.dumps({"origin": ORIGIN}),
    *[value(secret=v) for v in (None, "", 5, OLD[:-2], OLD + "ab", OLD.upper(), "x" * 64, OLD + "\n", [OLD])],
    *[value(origin=v) for v in ("", 5, [], False, "https://evil.example", ORIGIN + "/", f" {ORIGIN}",
                                ORIGIN.upper(), ORIGIN + ".evil.com")],
])
def test_an_invalid_stored_value_is_its_own_state_is_never_used_and_can_be_replaced(bad):
    settings_store.set_app_pref(settings_store.REMOTE_COMFYUI_CONNECTION_PREF, bad)
    loaded = connection.load()
    assert loaded == connection.Connection(RemoteConnectionStatus.INVALID, None)
    assert connection.public(loaded) == {"status": "invalid", "configured": False, "label": None, "key": None}
    connection.save(ORIGIN)
    assert connection.load().status is RemoteConnectionStatus.CONFIGURED
    assert stored()["secret"] != OLD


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
