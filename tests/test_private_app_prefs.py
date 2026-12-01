"""Private app prefs: the general /api/settings/app-prefs routes cannot see them.

A private pref (``settings_store.PRIVATE_APP_PREFS``) is stored next to the
other app prefs but read and changed only by the feature that owns it, so its
value never appears in an API reply.
"""
from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend import settings_store
from backend.settings_routes import router as settings_router

URL = "https://podsecret123-8188.proxy.runpod.net"
OTHER = "https://otherpod456-8188.proxy.runpod.net"
PREF = "remote_comfyui_connection"
PATH = f"/api/settings/app-prefs/{PREF}"


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(settings_store, "DB_PATH", tmp_path / "private_prefs.db")
    settings_store.init_db()
    app = FastAPI()
    app.include_router(settings_router)
    return TestClient(app)


def test_the_connection_pref_is_declared_private_once():
    assert settings_store.REMOTE_COMFYUI_CONNECTION_PREF == PREF
    assert settings_store.PRIVATE_APP_PREFS == frozenset({PREF})


@pytest.mark.parametrize("stored", [None, URL])
@pytest.mark.parametrize("query", ["", "?default=" + OTHER])
def test_get_is_the_same_404_whether_or_not_a_value_is_saved(client, stored, query):
    if stored:
        settings_store.set_app_pref(PREF, stored)
    r = client.get(PATH + query)
    assert r.status_code == 404
    assert r.json() == {"detail": "Unknown preference."}


@pytest.mark.parametrize("stored", [None, URL])
def test_put_is_the_same_404_and_changes_nothing(client, stored):
    if stored:
        settings_store.set_app_pref(PREF, stored)
    r = client.put(PATH, json={"value": OTHER})
    assert r.status_code == 404
    assert r.json() == {"detail": "Unknown preference."}
    assert settings_store.get_app_pref(PREF) == stored


@pytest.mark.parametrize("body", [{"wrong": OTHER}, {"value": [OTHER]}, OTHER])
def test_a_malformed_put_is_the_same_404_and_is_not_repeated(client, body):
    r = client.put(PATH, json=body)
    assert (r.status_code, r.json()) == (404, {"detail": "Unknown preference."})


def test_an_ordinary_pref_still_works(client):
    path = "/api/settings/app-prefs/ordinary"
    assert client.get(path + "?default=d").json() == {"name": "ordinary", "value": "d"}
    assert client.put(path, json={"value": "v"}).json() == {"name": "ordinary", "saved": True}
    assert client.get(path + "?default=d").json() == {"name": "ordinary", "value": "v"}


def test_the_full_app_hides_the_pref_too(client):
    from backend import main

    settings_store.set_app_pref(PREF, URL)
    full = TestClient(main.app)
    assert full.get(PATH).status_code == 404
    assert full.put(PATH, json={"value": OTHER}).status_code == 404
    assert settings_store.get_app_pref(PREF) == URL
