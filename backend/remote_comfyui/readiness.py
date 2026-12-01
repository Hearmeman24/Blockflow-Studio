"""Can this pod run this workflow now?

Every check asks the pod again: the workflow itself, each node class in its
graph, each model file it lists, and each select option. A matching model file
name does not prove what is in the file.

With LoRA controls it also reads the names a run may use. They are the pod's
own, exactly: the loader matches any other name loosely, or goes on without it.
"""
from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

from backend.remote_comfyui.client import MAX_LARGE_REPLY_BYTES, PodClient, PodError
from backend.remote_comfyui.discovery import discover, in_parallel, names_pod, shown
from backend.remote_comfyui.manifest import MAX_NAME, Manifest, SelectControl
from backend.remote_comfyui.states import ReadinessEvent, next_readiness
from backend.statuses import RemoteReadinessStatus

LORA_FOLDER = "loras"
MAX_SHOWN_LORAS = 2000

NOT_FOUND = ("This workflow is not on the connected pod, or its file was skipped. "
             "Check the pod's saved workflows, or choose another one.")


@dataclass(frozen=True)
class Missing:
    kind: str  # node, model or option
    name: str
    where: str | None = None  # a model's folder, an option's control label

    def public(self) -> dict[str, Any]:
        return {"kind": self.kind, "name": self.name, "where": self.where}


@dataclass(frozen=True)
class Readiness:
    status: RemoteReadinessStatus
    pod: str  # the key of the pod that was checked
    missing: tuple[Missing, ...] = ()
    message: str | None = None
    manifest: Manifest | None = None  # the one that was checked, when it was found
    # Every name a run may use, sorted. None without LoRA controls, or when the check failed.
    loras: tuple[str, ...] | None = None

    def public(self, workflow_id: str) -> dict[str, Any]:
        return {"workflow_id": workflow_id, "status": self.status.value,
                "missing": [m.public() for m in self.missing], "message": self.message,
                "pod": self.pod, "digest": self.manifest.digest if self.manifest else None,
                "loras": None if self.loras is None else list(self.loras[:MAX_SHOWN_LORAS]),
                "loras_truncated": self.loras is not None and len(self.loras) > MAX_SHOWN_LORAS}


def _options_missing(client: PodClient, node_class: str,
                     controls: Iterable[SelectControl]) -> dict[str, list[str]] | None:
    """Each control's options that the live node does not offer. None when the
    pod does not have the class: ComfyUI answers 200 and ``{}``."""
    def use(reply: Any) -> dict[str, list[str]] | None:
        if not isinstance(reply, dict):
            raise PodError("malformed")
        if node_class not in reply:
            return None
        if not isinstance(reply[node_class], dict):
            raise PodError("malformed")
        missing = {}
        for control in controls:
            offered = {o for o in _live_options(reply[node_class], control.input) if isinstance(o, str)}
            missing[control.name] = [o for o in control.options if o not in offered]
        return missing

    return client.get_json("/object_info/" + quote(node_class, safe=""), use=use, max_bytes=MAX_LARGE_REPLY_BYTES)


def _model_names(client: PodClient, folder: str, wanted: set[str] | None) -> set[str]:
    """Those of ``wanted`` that the pod has, or all it has for None."""
    def use(names: Any) -> set[str]:
        if not isinstance(names, list) or not all(isinstance(n, str) for n in names):
            raise PodError("malformed")
        return set(names) if wanted is None else wanted.intersection(names)

    # None: ComfyUI has no such model folder.
    return client.get_json_or_none("/models/" + quote(folder, safe=""), use=use) or set()


def _live_options(info: dict[str, Any], input_name: str) -> list[Any]:
    """``[[options], ...]`` (older nodes) or ``["COMBO", {"options": [...]}]``.
    Anything else offers nothing."""
    groups = info.get("input")
    for group in ("required", "optional"):
        specs = groups.get(group) if isinstance(groups, dict) else None
        spec = specs.get(input_name) if isinstance(specs, dict) else None
        if not isinstance(spec, list) or not spec:
            continue
        options = spec[0]
        if options == "COMBO" and len(spec) > 1 and isinstance(spec[1], dict):
            options = spec[1].get("options")
        return options if isinstance(options, list) else []
    return []


def _usable_loras(manifest: Manifest, names: set[str], client: PodClient) -> tuple[str, ...]:
    locked = {m.name for m in manifest.models if m.folder == LORA_FOLDER}
    return tuple(sorted(n for n in names - locked
                        if 0 < len(n) <= MAX_NAME and n.isprintable() and not names_pod(n, client.pod)))


def find_missing(client: PodClient, manifest: Manifest) -> tuple[tuple[Missing, ...], tuple[str, ...] | None]:
    """What is missing, and ``Readiness.loras``, which come from the same reply
    as the models in that folder. Raises ``PodError`` when the pod cannot be read."""
    client.confirm_reachable()
    classes = manifest.node_classes()
    # An option that is a number in the graph has no list on the live node.
    listed = [c for c in manifest.controls if isinstance(c, SelectControl) and c.values is None]
    selects: dict[str, list[SelectControl]] = {c: [] for c in classes}
    for control in listed:
        selects[manifest.api[control.node]["class_type"]].append(control)
    nodes = dict(zip(classes, in_parallel(lambda c: _options_missing(client, c, selects[c]), classes), strict=True))
    wanted: dict[str, set[str] | None] = {}
    for model in manifest.models:
        wanted[model.folder] = {m.name for m in manifest.models if m.folder == model.folder}
    if manifest.loras:
        wanted[LORA_FOLDER] = None
    models = dict(zip(wanted, in_parallel(lambda f: _model_names(client, f, wanted[f]), wanted), strict=True))

    missing = [Missing("node", shown(c, client.pod)) for c in classes if nodes[c] is None]
    missing += [Missing("model", shown(m.name, client.pod), shown(m.folder, client.pod))
                for m in manifest.models if m.name not in models[m.folder]]
    for control in listed:
        options = nodes[manifest.api[control.node]["class_type"]]
        if options is not None:  # else it is already listed as a missing node
            missing += [Missing("option", o, control.label) for o in options[control.name]]
    return tuple(missing), _usable_loras(manifest, models[LORA_FOLDER], client) if manifest.loras else None


def check(client: PodClient, workflow_id: str) -> Readiness:
    state = RemoteReadinessStatus.CHECKING
    pod = client.pod.key
    manifest: Manifest | None = None
    try:
        found = discover(client, workflow_id)
        manifest = found.manifest
        if found.incomplete:  # an unread file could have the same id
            return Readiness(next_readiness(state, ReadinessEvent.CONNECTION_FAILED), pod, message=found.unread,
                             manifest=manifest)
        if manifest is None:
            return Readiness(next_readiness(state, ReadinessEvent.WORKFLOW_NOT_FOUND), pod, message=NOT_FOUND)
        missing, loras = find_missing(client, manifest)
    except PodError as err:
        return Readiness(next_readiness(state, ReadinessEvent.CONNECTION_FAILED), pod, message=err.message,
                         manifest=manifest)
    event = ReadinessEvent.FOUND_MISSING if missing else ReadinessEvent.PASSED
    return Readiness(next_readiness(state, event), pod, missing, manifest=manifest, loras=loras)
