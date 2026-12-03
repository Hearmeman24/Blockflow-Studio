"""The character sheet's default prompt and the route that serves it.

The sheet is an ordinary image reference the user marks as their character's
sheet (`characters.sheet_id`); what the backend adds is the prompt that makes
it: the same one the HearmemanAI trainer sends to Seedream 5.5 for its
reference sheet. It is served so the app never keeps a second copy, and a
user's edit is one app preference.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from backend import (  # noqa: E402
    character_routes,
    character_sheet,
    db,
    output_folder,
    settings_routes,
    settings_store,
)
from backend.byok import catalog as catalog_module  # noqa: E402
from backend.job_store import JOB_SOURCES  # noqa: E402

URL = "/api/characters/sheet/prompt"


@pytest.fixture
def env(tmp_path, monkeypatch):
    out = tmp_path / "outputs"
    out.mkdir()
    db_file = tmp_path / "t.db"
    monkeypatch.setattr(db, "DB_PATH", db_file)
    monkeypatch.setattr(settings_store, "DB_PATH", db_file)
    settings_store.init_db()
    monkeypatch.setattr(output_folder, "_state", output_folder.pinned_state(out))
    app = FastAPI()
    app.include_router(character_routes.router)
    app.include_router(settings_routes.router)
    return TestClient(app)


# ------------------------------------------------------------- the prompt text


def test_default_prompt_is_the_trainers_sheet_prompt():
    p = character_sheet.DEFAULT_SHEET_PROMPT
    for phrase in (
        "character reference sheet",
        "eight equally sized cells",
        "four columns across and two rows down",
        "front, three-quarter and profile face views and standing views",
        "Neutral lighting and a clean plain backdrop",
    ):
        assert phrase in p, phrase
    # It describes a neutral, non-explicit sheet, and it works for one or many
    # references, so it must not say "the supplied image".
    assert "supplied image." not in p
    assert "photo or photos" in p


def test_default_prompt_fits_every_image_to_image_model():
    """The shortest prompt budget of any image-to-image model in the ledger."""
    limits = [
        mode.prompt.max_length
        for model in catalog_module.CATALOG
        for offering in model.offerings
        for mode in offering.modes
        if offering.offered and mode.supported and mode.mode == "image_to_image"
        and mode.prompt.requirement != "none" and mode.prompt.max_length
    ]
    assert limits, "the ledger has no image-to-image model with a prompt limit"
    assert len(character_sheet.DEFAULT_SHEET_PROMPT) <= min(limits)


# ------------------------------------------------------------------- the route


def test_route_serves_the_default_until_a_prompt_is_saved(env):
    r = env.get(URL)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body == {
        "ok": True,
        "prompt": character_sheet.DEFAULT_SHEET_PROMPT,
        "default": character_sheet.DEFAULT_SHEET_PROMPT,
        "saved": None,
        "max_references": character_sheet.MAX_REFERENCES,
    }
    assert character_sheet.MAX_REFERENCES == 5


def test_a_saved_prompt_is_served_and_empty_goes_back_to_the_default(env):
    put = env.put("/api/settings/app-prefs/character_sheet_prompt",
                  json={"value": "Ten cells, one per emotion."})
    assert put.status_code == 200, put.text
    body = env.get(URL).json()
    assert body["saved"] == "Ten cells, one per emotion."
    assert body["prompt"] == "Ten cells, one per emotion."
    assert body["default"] == character_sheet.DEFAULT_SHEET_PROMPT

    env.put("/api/settings/app-prefs/character_sheet_prompt", json={"value": "   "})
    body = env.get(URL).json()
    assert body["saved"] is None and body["prompt"] == character_sheet.DEFAULT_SHEET_PROMPT


def test_a_saved_prompt_is_limited_in_length(env):
    r = env.put("/api/settings/app-prefs/character_sheet_prompt",
                json={"value": "x" * (character_sheet.MAX_PROMPT_LENGTH + 1)})
    assert r.status_code == 400
    assert env.get(URL).json()["saved"] is None
    assert env.put("/api/settings/app-prefs/character_sheet_prompt",
                   json={"value": "x" * character_sheet.MAX_PROMPT_LENGTH}).status_code == 200


def test_the_sheet_route_does_not_hide_a_character(env):
    made = env.post("/api/characters", params={"name": "Sheet"},
                    headers={"X-Filename": "a.png"}, content=b"FACE")
    assert made.status_code == 200, made.text
    cid = made.json()["character"]["id"]
    assert env.get(f"/api/characters/{cid}").json()["character"]["id"] == cid
    assert env.get(URL).status_code == 200
    assert env.get("/api/characters/sheet").status_code == 404
    assert env.get("/api/characters/nope/prompt").status_code == 404


# ------------------------------------------------------------- the job's source


def test_a_sheet_job_says_where_it_came_from():
    """Sheet generations are not pipeline runs; the job still says what made it."""
    assert "character_sheet" in JOB_SOURCES
