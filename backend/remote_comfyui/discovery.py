"""Find the labelled workflows saved on the pod.

ComfyUI lists the files under ``workflows/``; each ``.json`` file whose
``extra`` has a ``blockflow`` section is parsed. A file that cannot be used is
skipped with a reason and never stops the others. The pod's own address is
never shown: it is masked in display text, and a workflow whose metadata
contains it is skipped (changing an id or an option would be wrong).

The pod is untrusted, so the listing, the files read, their sizes and the
parsing are all limited. A file that may hold a workflow and was not read
because of a limit or the connection makes the discovery incomplete.
"""
from __future__ import annotations

import json
import re
import threading
from collections import Counter
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, TypeVar
from urllib.parse import quote

from backend.remote_comfyui.client import CONNECTION_KINDS, PodClient, PodError, StatusError
from backend.remote_comfyui.connection import Pod
from backend.remote_comfyui.manifest import Manifest, ManifestError, parse_manifest

LISTING_PATH = "/userdata?dir=workflows&recurse=true"
MAX_LISTED = 10_000  # entries of the listing that are looked at
MAX_FILES = 200
MAX_FILE_BYTES = 2 * 1024 * 1024
MAX_TOTAL_BYTES = 32 * 1024 * 1024  # of all files in one discovery
MAX_SKIPPED = 50
MAX_PATH = 512
MAX_SHOWN = 200
PARALLEL_REQUESTS = 8
# Shorter ids could match ordinary text. The whole host is always masked.
_MIN_POD_ID = 8

# The proxy's own errors: it could not get an answer from the pod.
_GATEWAY_ERRORS = frozenset({502, 503, 504})

_MOVE = "Move the workflows you don't use out of ComfyUI's workflows folder, then try again."
_READS = f"BlockFlow reads at most {MAX_FILES} files and {MAX_TOTAL_BYTES // 1024 ** 2} MB"
NOT_REACHED = "Can't connect well enough to read every workflow on the pod, so this one can't be used yet. Try again."
TOO_MUCH = f"BlockFlow could not read every workflow on the pod: {_READS}. {_MOVE}"
_FILE_REASONS = {
    "too_large": f"The file is larger than {MAX_FILE_BYTES // 1024 ** 2} MB.",
    "malformed": "The file is not valid JSON.",
}

T = TypeVar("T")
R = TypeVar("R")


@dataclass(frozen=True)
class Skipped:
    path: str  # display text, see ``shown``
    reason: str


@dataclass(frozen=True)
class Discovery:
    workflows: tuple[dict[str, Any], ...]  # ``Manifest.public()``
    manifest: Manifest | None  # the wanted one, when exactly one file has its id
    skipped: tuple[Skipped, ...]
    unread: str | None  # why a file that may hold a workflow was not read

    @property
    def incomplete(self) -> bool:
        return self.unread is not None


@dataclass(frozen=True)
class _File:
    workflow: dict[str, Any] | None = None
    reason: str | None = None
    unread: str | None = None
    http_error: bool = False  # about this file only if the pod still answers


class BudgetSpent(Exception):
    """The files of one discovery are too large together."""


class ByteBudget:
    """The bytes that one discovery's threads may read together."""

    def __init__(self, total: int) -> None:
        self._left = total
        self._lock = threading.Lock()

    def spend(self, count: int) -> None:
        """Once it is spent, every call raises, also for 0 bytes."""
        with self._lock:
            self._left -= count
            if self._left < 0:
                raise BudgetSpent


def in_parallel(fn: Callable[[T], R], items: Iterable[T]) -> list[R]:
    """The results in order; the first error is raised."""
    def run(item: T) -> R:
        try:
            return fn(item)
        except PodError as err:  # what it remembers can hold the reply it is about
            err.__context__ = None
            raise err.with_traceback(None)

    with ThreadPoolExecutor(max_workers=PARALLEL_REQUESTS) as pool:
        return list(pool.map(run, items))


def _address(pod: Pod) -> re.Pattern[str]:
    parts = [pod.host, *([pod.pod_id] if len(pod.pod_id) >= _MIN_POD_ID else [])]
    return re.compile("|".join(map(re.escape, parts)), re.IGNORECASE)


def names_pod(text: str, pod: Pod) -> bool:
    return _address(pod).search(text) is not None


def shown(text: str, pod: Pod) -> str:
    """Pod text that is safe to display: printable, short and without its address."""
    printable = "".join(ch if ch.isprintable() else "?" for ch in _address(pod).sub("…", text))
    return printable if len(printable) <= MAX_SHOWN else printable[:MAX_SHOWN - 1] + "…"


def _is_safe_path(path: str) -> bool:
    """A plain relative path. ComfyUI decodes "%" a second time, so a name
    with one could reach another file."""
    return (len(path) <= MAX_PATH and path.isprintable() and not set(path) & {"%", "\\"}
            and all(part not in ("", ".", "..") for part in path.split("/")))


@dataclass
class _Reader:
    """Reads the files of one discovery. Of every workflow it keeps only what
    is listed, and the whole manifest of the one that is wanted."""

    client: PodClient
    wanted: str | None
    budget: ByteBudget
    found: list[Manifest] = field(default_factory=list)  # wanted: at most one, none after a second
    matches: int = 0

    def read(self, path: str) -> _File:
        try:
            self.budget.spend(0)
            return self.client.get_json("/userdata/" + quote(f"workflows/{path}", safe=""), use=self._use,
                                        max_bytes=MAX_FILE_BYTES, on_bytes=self.budget.spend)
        except BudgetSpent:
            return _File(reason=f"Not read: {_READS}. {_MOVE}", unread=TOO_MUCH)
        except PodError as err:
            if isinstance(err, StatusError) and err.status not in _GATEWAY_ERRORS:
                return _File(http_error=True, reason="The file is no longer there." if err.status == 404
                             else "ComfyUI could not send this file.")
            return _File(reason=_FILE_REASONS.get(err.kind, err.message),
                         unread=NOT_REACHED if err.kind in CONNECTION_KINDS else None)

    def _use(self, doc: Any) -> _File:
        """Runs for one file at a time (``PodClient.get_json``)."""
        extra = doc.get("extra") if isinstance(doc, dict) else None
        if not isinstance(extra, dict) or "blockflow" not in extra:
            return _File()  # an ordinary workflow
        try:
            manifest = parse_manifest(extra["blockflow"])
        except ManifestError as err:
            return _File(reason=str(err))
        public = manifest.public()
        # What replies, job records and progress messages are made of.
        kept = [public, manifest.stages, manifest.output.node]
        if names_pod(json.dumps(kept, ensure_ascii=False), self.client.pod):
            return _File(reason="Its labels contain the pod's address.")
        if manifest.id == self.wanted:
            self.matches += 1
            self.found = [manifest] if self.matches == 1 else []
        return _File(workflow=public)


def _names(listing: Any) -> tuple[list[str], int]:
    """The .json names, and how many entries were not looked at."""
    if not isinstance(listing, list):
        raise PodError("malformed")
    names = dict.fromkeys(p for p in listing[:MAX_LISTED] if isinstance(p, str) and p.lower().endswith(".json"))
    return list(names), max(0, len(listing) - MAX_LISTED)


def _settle_http_errors(client: PodClient, files: list[_File]) -> list[_File]:
    """One check, after the last error, decides for all of them."""
    if not any(f.http_error for f in files):
        return files
    try:
        client.confirm_reachable()
    except PodError as err:
        lost = _File(reason=err.message, unread=NOT_REACHED)
        return [lost if f.http_error else f for f in files]
    return files


def discover(client: PodClient, wanted: str | None = None) -> Discovery:
    """``wanted``: the id whose whole manifest is needed. Raises ``PodError``
    when the pod cannot be read at all."""
    client.confirm_reachable()
    # None: ComfyUI answers, and nothing has been saved yet.
    names, unlisted = client.get_json_or_none(LISTING_PATH, use=_names) or ([], 0)
    skipped = [Skipped(shown(p, client.pod), "The file name is not a plain path.")
               for p in names if not _is_safe_path(p)]
    paths = sorted(p for p in names if _is_safe_path(p))  # the listing's order is random
    reader = _Reader(client, wanted, ByteBudget(MAX_TOTAL_BYTES))
    files = _settle_http_errors(client, in_parallel(reader.read, paths[:MAX_FILES]))

    ids = Counter(f.workflow["id"] for f in files if f.workflow)
    workflows = []
    for path, file in zip(paths, files, strict=False):
        reason = file.reason
        if file.workflow and ids[file.workflow["id"]] > 1:
            reason = "Another workflow on the pod has the same id."
        elif file.workflow:
            workflows.append(file.workflow)
        if reason:
            skipped.append(Skipped(shown(path, client.pod), reason))
    over = [f"{len(paths) - MAX_FILES} more files were not read. {_READS}. {_MOVE}"] if len(paths) > MAX_FILES else []
    if unlisted:
        over.append(f"{unlisted} more entries were not looked at (BlockFlow looks at {MAX_LISTED}). {_MOVE}")
    skipped = [*(Skipped("workflows", reason) for reason in over), *skipped]
    if len(skipped) > MAX_SKIPPED:
        rest = len(skipped) - MAX_SKIPPED + 1
        skipped = [*skipped[:MAX_SKIPPED - 1], Skipped("workflows", f"{rest} more files were skipped.")]

    unread = {f.unread for f in files if f.unread} | ({TOO_MUCH} if over else set())
    return Discovery(
        workflows=tuple(sorted(workflows, key=lambda w: (w["title"].lower(), w["id"]))),
        manifest=reader.found[0] if reader.found else None,
        skipped=tuple(skipped),
        # Trying again does not help with a limit, so that is what to say.
        unread=TOO_MUCH if TOO_MUCH in unread else next(iter(unread), None),
    )
