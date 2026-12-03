"""The character sheet: the prompt that makes one, and its limits.

A character sheet is an ordinary ``kind="image"`` reference the user marks as
their character's sheet (``characters.sheet_id``). What this module owns is the
prompt the app suggests for it: the same neutral multi-angle model sheet the
HearmemanAI trainer sends to Seedream 5.5 (``REALISM_SHEET_PROMPT`` in
``apps/trainer/aws-orchestration/runtime/realism-catalog.ts``), worded for one
*or several* reference photos because BlockFlow lets the user pick up to
``MAX_REFERENCES`` of the character's own images.

The text lives here so the app has one copy: the generate-sheet modal reads it
through ``GET /api/characters/sheet/prompt`` and a user's edit is stored in the
``character_sheet_prompt`` app preference (an empty pref means "use the
default").
"""
from __future__ import annotations

from backend import settings_store

MAX_REFERENCES = 5
"""How many of the character's references one sheet is built from."""

MAX_PROMPT_LENGTH = 4000
"""The saved prompt's cap. Every image-to-image model in the ledger takes at
least 5000 characters, so a prompt this short always reaches the provider."""

PROMPT_PREF = "character_sheet_prompt"

DEFAULT_SHEET_PROMPT = (
    "Create a neutral, non-explicit character reference sheet of the same person shown in the supplied "
    "reference photo or photos. Preserve the visible clothing as it appears in the references rather than "
    "designing a new outfit. Keep the same face, identity, visible body proportions, and silhouette "
    "consistent across views. Do not invent tattoos, jewelry, markings, or other specific details. Treat "
    "unseen lower-body details as uncertain and infer them conservatively. Create a photographic model sheet "
    "divided into eight equally sized cells, four columns across and two rows down. Include distinct front, "
    "three-quarter and profile face views and standing views. Keep the visible clothes and how they sit on the "
    "body consistent throughout; preserve the proportions without slimming or reshaping. Neutral lighting and "
    "a clean plain backdrop."
)

SHEET_PARAMS = {"aspect_ratio": "3:4", "resolution": "2K", "output_format": "png"}
"""What the trainer asks Seedream for a sheet. A model that cannot do one of
these keeps its own default instead (``frontend/src/lib/characters/sheet.ts``)."""


def saved_prompt() -> str | None:
    """The user's own sheet prompt, or None when the default is used."""
    value = settings_store.get_app_pref(PROMPT_PREF)
    if not isinstance(value, str) or not value.strip():
        return None
    return value


def prompt() -> str:
    """The prompt the modal starts from: the user's, or the default."""
    return saved_prompt() or DEFAULT_SHEET_PROMPT
