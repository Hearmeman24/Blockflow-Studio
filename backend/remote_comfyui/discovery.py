"""Find the labelled workflows saved on the pod.

ComfyUI lists the files under ``workflows/``; each ``.json`` file whose
``extra`` has a ``blockflow`` section is parsed. A file that cannot be used is
skipped with a reason and never stops the others. The pod's own address is
never shown: it is masked in display text, and a workflow whose metadata
contains it is skipped (changing an id or an option would be wrong).
"""
from __future__ import annotations

import json
import re
from collections import Counter
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any, TypeVar
from urllib.parse import quote

from backend.remote_comfyui.client import CONNECTION_KINDS, PodClient, PodError
from backend.remote_comfyui.connection import Pod
from backend.remote_comfyui.manifest import Manifest, ManifestError, parse_manifest

LISTING_PATH = "/userdata?dir=workflows&recurse=true"
MAX_FILES = 200
MAX_SKIPPED = 50
MAX_PATH = 512
MAX_SHOWN = 200
PARALLEL_REQUESTS = 8
# Shorter ids could match ordinary text. The whole host is always masked.
_MIN_POD_ID = 8

T = TypeVar("T")
R = TypeVar("R")


@dataclass(frozen=True)
class Skipped:
    path: str  # display text, see ``shown``
    reason: str


@dataclass(frozen=True)
class Discovery:
    manifests: tuple[Manifest, ...]
    skipped: tuple[Skipped, ...]
    # A file could not be reached, so a workflow may be there and not listed.
    incomplete: bool


@dataclass(frozen=True)
class _File:
    manifest: Manifest | None = None
    reason: str | None = None
    unreached: bool = False


def in_parallel(fn: Callable[[T], R], items: Iterable[T]) -> list[R]:
    """The results in order; the first error is raised."""
    with ThreadPoolExecutor(max_workers=PARALLEL_REQUESTS) as pool:
        return list(pool.map(fn, items))


def _address(pod: Pod) -> re.Pattern[str]:
    parts = [pod.host, *([pod.pod_id] if len(pod.pod_id) >= _MIN_POD_ID else [])]
    return re.compile("|".join(map(re.escape, parts)), re.IGNORECASE)


def shown(text: str, pod: Pod) -> str:
    """Pod text that is safe to display: printable, short and without its address."""
    printable = "".join(ch if ch.isprintable() else "?" for ch in _address(pod).sub("…", text))
    return printable if len(printable) <= MAX_SHOWN else printable[:MAX_SHOWN - 1] + "…"


def _is_safe_path(path: str) -> bool:
    """A plain relative path. ComfyUI decodes "%" a second time, so a name
    with one could reach another file."""
    return (len(path) <= MAX_PATH and path.isprintable() and not set(path) & {"%", "\\"}
            and all(part not in ("", ".", "..") for part in path.split("/")))


def _read(client: PodClient, path: str) -> _File:
    try:
        doc = client.get_json_or_none("/userdata/" + quote(f"workflows/{path}", safe=""))
    except PodError as err:
        return _File(reason=err.message, unreached=err.kind in CONNECTION_KINDS)
    if doc is None:
        return _File(reason="The file is no longer there.")
    extra = doc.get("extra") if isinstance(doc, dict) else None
    if not isinstance(extra, dict) or "blockflow" not in extra:
        return _File()  # an ordinary workflow
    try:
        manifest = parse_manifest(extra["blockflow"])
    except ManifestError as err:
        return _File(reason=str(err))
    # What replies, job records and progress messages are made of.
    kept = [manifest.public(), manifest.stages, manifest.output.node]
    if _address(client.pod).search(json.dumps(kept, ensure_ascii=False)):
        return _File(reason="Its labels contain the pod's address.")
    return _File(manifest=manifest)


def _listing(client: PodClient) -> list[Any]:
    listing = client.get_json_or_none(LISTING_PATH)
    if listing is None:
        return []  # ComfyUI answers, and nothing has been saved yet
    if not isinstance(listing, list):
        raise PodError("malformed")
    return listing


def discover(client: PodClient) -> Discovery:
    """Raises ``PodError`` when the pod cannot be read at all."""
    client.confirm_reachable()
    names = dict.fromkeys(p for p in _listing(client) if isinstance(p, str) and p.lower().endswith(".json"))
    skipped = [Skipped(shown(p, client.pod), "The file name is not a plain path.")
               for p in names if not _is_safe_path(p)]
    paths = [p for p in names if _is_safe_path(p)]
    files = in_parallel(lambda path: _read(client, path), paths[:MAX_FILES])

    ids = Counter(f.manifest.id for f in files if f.manifest)
    manifests = []
    for path, file in zip(paths, files, strict=False):
        reason = file.reason
        if file.manifest and ids[file.manifest.id] > 1:
            reason = "Another workflow on the pod has the same id."
        elif file.manifest:
            manifests.append(file.manifest)
        if reason:
            skipped.append(Skipped(shown(path, client.pod), reason))
    if len(paths) > MAX_FILES:
        skipped.insert(0, Skipped("workflows", f"{len(paths) - MAX_FILES} more files were not read "
                                               f"(BlockFlow reads {MAX_FILES})."))
    if len(skipped) > MAX_SKIPPED:
        rest = len(skipped) - MAX_SKIPPED + 1
        skipped = [*skipped[:MAX_SKIPPED - 1], Skipped("workflows", f"{rest} more files were skipped.")]
    return Discovery(tuple(sorted(manifests, key=lambda m: (m.title.lower(), m.id))), tuple(skipped),
                     incomplete=any(f.unreached for f in files))
