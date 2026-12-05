"""Tool group: characters (/api/characters). List, read and create.

A character is a named set of image, video and audio files, kept on the
app's Characters page. These tools never edit or delete one. `generate` takes
their files through the `character` reference form (see `references.py`) and
links a run to one with its `character` parameter.
"""

from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote

from blockflow_mcp import character_lookup as lookup
from blockflow_mcp import references as reference_input
from blockflow_mcp.client import BackendError, ToolFailure, checked, get_client, tool

# The backend's limits (backend/characters.py), checked before anything is created.
MAX_NAME_LENGTH = 80
MAX_DESCRIPTION_LENGTH = 4000


def _file_path(file: dict[str, Any], roots: list[Path]) -> str | None:
    """The file's absolute path on this computer, None when it cannot be found."""
    found = reference_input.local_file(lookup.app_path(file), roots)
    return str(found) if found else None


def _file_ref(file: dict[str, Any], roots: list[Path]) -> dict[str, Any]:
    return {"id": file.get("id"), "label": file.get("label"), "description": file.get("description") or "",
            "path": lookup.app_path(file),
            "file_path": _file_path(file, roots)}


def _summary(character: dict[str, Any], roots: list[Path]) -> dict[str, Any]:
    face = lookup.default_media(character, "image")
    audio = lookup.default_media(character, "audio")
    return {
        "id": character.get("id"),
        "name": character.get("name"),
        "description": character.get("description") or "",
        "counts": {kind: len(lookup.media_of(character, kind)) for kind in lookup.KINDS},
        "default_face": _file_ref(face, roots) if face else None,
        "default_audio": _file_ref(audio, roots) if audio else None,
    }


def _file(file: dict[str, Any], default_id: Any, sheet_id: Any, roots: list[Path]) -> dict[str, Any]:
    return {"id": file.get("id"), "kind": file.get("kind"), "label": file.get("label"),
            "description": file.get("description") or "", "path": lookup.app_path(file), "file_path": _file_path(file, roots), "size_bytes": file.get("size_bytes"), "width": file.get("width"),
            "height": file.get("height"), "duration_s": file.get("duration_s"),
            "is_default": bool(default_id) and file.get("id") == default_id,
            "is_sheet": bool(sheet_id) and file.get("id") == sheet_id}


def _details(found: dict[str, Any], roots: list[Path]) -> dict[str, Any]:
    references: dict[str, list[dict[str, Any]]] = {}
    sheet_id = found.get("sheet_id")
    for kind in lookup.KINDS:
        field = lookup.DEFAULT_FIELDS.get(kind)
        default_id = found.get(field) if field else None
        references[kind] = [_file(f, default_id, sheet_id, roots) for f in lookup.media_of(found, kind)]
    return {
        "id": found.get("id"), "name": found.get("name"), "description": found.get("description") or "",
        "created_at": found.get("created_at"), "updated_at": found.get("updated_at"),
        "default_face_id": found.get("default_face_id"), "default_audio_id": found.get("default_audio_id"),
        "sheet_id": sheet_id, "references": references}


@tool(read_only=True)
def list_characters() -> dict[str, Any]:
    """List the characters saved in BlockFlow (read-only).

    A character is a named person or subject with reference files: images (one
    is the default face), videos and audio clips (one is the default audio,
    e.g. the character's voice). `create_character` makes a new one; they are
    edited on the app's Characters page.

    Each entry has `id` (char_...), `name`, `description`, `counts` per kind
    (`image`, `video`, `audio`), and the `default_face` / `default_audio`
    ({id, label, description, path, file_path}) or null. A file's
    `description` is the user's own note on what it shows or is for (may be
    empty); `get_character` gives it for every file. `path` is the file's /outputs/...
    app path; `file_path` is its absolute path on this computer (null when the
    file cannot be found), which you can open to look at the file.

    Use a character in `generate` references by name or id:
    {kind: "image", character: "Mia"} (default face),
    {kind: "audio", character: "Mia"} (default audio),
    {kind: "video" | "audio" | "image", character: "Mia", media: "<label or id>"}.
    Audio is sent to the model as audio; the prompt says what to do with it.
    Next step: `get_character` for every file of one character."""
    client = get_client()
    characters = lookup.fetch_characters(client)
    roots = reference_input.output_folders(client)
    return {"ok": True, "characters": [_summary(c, roots) for c in characters]}


@tool(read_only=True)
def get_character(character: str) -> dict[str, Any]:
    """Read one character with all its files (read-only).

    `character` is a character id (char_...) or its name (case-insensitive,
    surrounding space ignored).

    Returns `character`: `id`, `name`, `description`, `created_at`,
    `updated_at`, `default_face_id`, `default_audio_id`, `sheet_id` and
    `references`, the
    files per kind (`image`, `video`, `audio`) in the character's order. Each
    file has `id` (media_...), `kind`, `label`, `description` (the user's
    own note on what the file shows or is for; may be empty), `path` (its /outputs/... app
    path), `file_path` (its absolute path on this computer, null when the
    file cannot be found), `size_bytes`, `width`, `height`, `duration_s`
    (null when unknown), `is_default` (the default face or default audio) and
    `is_sheet` (the image the user marked as this character's reference sheet).

    To see what a reference shows (a face, an outfit, a pose), open its
    `file_path` with your file or image viewing tool before writing a prompt
    that relies on it; the /outputs/... `path` is not a file on disk.

    Pass a file to `generate` as a reference with the character and the file's
    label or id:
    {kind: "image", character: "Mia", media: "side view.png"},
    {kind: "video", character: "Mia", media: "media_..."}.
    Without `media`, an image is the default face and an audio the default
    audio; video needs `media`."""
    client = get_client()
    found = lookup.find_character(client, character)
    return {"ok": True, "character": _details(found, reference_input.output_folders(client))}


def _source(field: str, kind: str, raw: Any, roots: list[Path]) -> Path:
    """The checked file for a path on this computer or an /outputs/... app path."""

    def fail(error: str, message: str) -> ToolFailure:
        return ToolFailure(error, f"{field}: {message}", field=field)

    if not isinstance(raw, str) or not raw.strip():
        raise fail("invalid_path", "a file path is required.")
    raw = raw.strip()
    if raw.lower().startswith(("http://", "https://")):
        raise fail("invalid_path", "web URLs are not accepted here; use an absolute file path or an /outputs/... "
                                   "app path.")
    if not raw.startswith(lookup.OUTPUTS_PREFIX):
        return reference_input.check_file(kind, raw, fail)
    rel = unquote(raw[len(lookup.OUTPUTS_PREFIX):])
    if not rel or "\x00" in rel or rel.startswith("/") or ".." in rel.replace("\\", "/").split("/"):
        raise fail("unsafe_path", f"{raw!r} is not a file inside the BlockFlow output folder.")
    for root in roots:
        path = (root / rel).resolve()
        if path.is_relative_to(root) and path.is_file():
            return reference_input.check_file(kind, str(path), fail)
    raise fail("missing_file", f"{raw} does not exist.")


def _upload(path: Path, api_path: str, **params: str) -> dict[str, Any]:
    """Send one file; the character the backend answers with."""
    status, body = get_client().post(
        api_path, params=params, data=path.read_bytes(), timeout=reference_input.UPLOAD_TIMEOUT_S,
        headers={"Content-Type": "application/octet-stream", "X-Filename": quote(path.name, safe="")})
    return _character(checked(status, body, f"Saving {path.name}"))


def _character(body: dict[str, Any]) -> dict[str, Any]:
    found = body.get("character")
    if not isinstance(found, dict) or not isinstance(found.get("id"), str):
        raise BackendError("bad_response", "BlockFlow's reply does not name the character.", may_have_arrived=True)
    return found


@tool(read_only=False)
def create_character(name: str, face: str, description: str = "",
                     files: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Create a character: a named person or subject to use in generations.
    Only create one the user asked for. Costs nothing.

    - name: up to 80 characters. A name already in use (ignoring case) is refused.
    - face: the face image, which becomes the default face. An absolute file
      path on this computer or an /outputs/... app path; web URLs are not accepted.
    - description: optional, up to 4000 characters.
    - files: optional extra files, [{kind: image|video|audio, path}], with
      paths like `face`. The first audio clip becomes the default audio.

    Every input is checked before anything is created. Returns `character_id`,
    `character` (as `get_character` shows it), `complete`, and `failed`: the
    items that could not be saved. The character is kept when an item fails,
    so never call this again for the same character. If the result says it may
    have been created, check `list_characters` before trying again."""
    client = get_client()
    if not isinstance(name, str) or not name.strip() or len(name.strip()) > MAX_NAME_LENGTH:
        raise ToolFailure("invalid_name", f"'name' must be text of 1 to {MAX_NAME_LENGTH} characters.")
    name = name.strip()
    description = "" if description is None else description
    if not isinstance(description, str) or len(description) > MAX_DESCRIPTION_LENGTH:
        raise ToolFailure("invalid_description",
                          f"'description' must be text of at most {MAX_DESCRIPTION_LENGTH} characters.")
    if files is not None and not isinstance(files, list):
        raise ToolFailure("invalid_files", "'files' must be a list of {kind: image|video|audio, path}.")
    roots = reference_input.output_folders(client)
    face_path = _source("face", "image", face, roots)
    extra: list[tuple[str, Path]] = []
    for i, item in enumerate(files or []):
        kind = item.get("kind") if isinstance(item, dict) else None
        kind = reference_input.KIND_ALIASES.get(kind, kind) if isinstance(kind, str) else None
        if kind not in lookup.KINDS:
            raise ToolFailure("invalid_files", f"files[{i}] must be {{kind: image|video|audio, path}}.",
                              field=f"files[{i}]")
        extra.append((kind, _source(f"files[{i}]", kind, item.get("path"), roots)))
    same = lookup.named(lookup.fetch_characters(client), name)
    if same:
        raise ToolFailure("duplicate_name", f"A character named {same[0].get('name')!r} already exists. Use it, or "
                                            "choose another name.", candidates=[c.get("id") for c in same])

    try:  # sent once and never retried: a second call could make a second character
        latest = _upload(face_path, "/api/characters", name=name)
    except BackendError as exc:
        if not exc.may_have_arrived:
            raise
        raise ToolFailure(exc.kind, f"{exc.message} The character may have been created: check list_characters "
                                    "before trying again.") from None
    character_id = latest["id"]
    failed: list[dict[str, str]] = []

    def step(item: str, send: Any) -> None:
        nonlocal latest
        try:
            latest = send()
        except ToolFailure as exc:
            failed.append({"item": item, "message": exc.result["error"]["message"]})
        except BackendError as exc:
            unsure = " It may have been saved; check get_character." if exc.may_have_arrived else ""
            failed.append({"item": item, "message": exc.message + unsure})
        except Exception as exc:  # noqa: BLE001 - the character exists, so its id must be returned
            failed.append({"item": item, "message": f"It could not be saved ({type(exc).__name__})."})

    def describe() -> dict[str, Any]:
        status, body = client.request("PATCH", f"/api/characters/{character_id}",
                                      json_body={"description": description})
        return _character(checked(status, body, "Saving the description"))

    if description:
        step("description", describe)
    for i, (kind, path) in enumerate(extra):
        step(f"files[{i}]", lambda kind=kind, path=path: _upload(
            path, f"/api/characters/{character_id}/media", kind=kind))

    result: dict[str, Any] = {"ok": True, "character_id": character_id, "complete": not failed, "failed": failed}
    try:
        result["character"] = _details(latest, reference_input.output_folders(client))
    except ToolFailure:
        result["character"] = None  # created, but its record could not be read; get_character shows it
    if failed:
        result["next"] = ("The character was created. Do not call create_character again; tell the user what is "
                          "missing so they can add it on the Characters page.")
    return result


TOOLS = [list_characters, get_character, create_character]
