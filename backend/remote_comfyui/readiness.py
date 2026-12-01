"""Can this pod run this workflow now?

Every check asks the pod again: the workflow itself, each node class in its
graph, each model file it lists, and each select option. A matching model file
name does not prove what is in the file.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

from backend.remote_comfyui.client import PodClient, PodError
from backend.remote_comfyui.discovery import discover, in_parallel, shown
from backend.remote_comfyui.manifest import Manifest, SelectControl
from backend.remote_comfyui.states import ReadinessEvent, next_readiness
from backend.statuses import RemoteReadinessStatus

NOT_FOUND = ("This workflow is not on the connected pod, or its file was skipped. "
             "Check the pod's saved workflows, or choose another one.")
NOT_ALL_READ = ("Can't connect well enough to read every workflow on the pod, and this one was not found. "
                "Try again.")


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
    missing: tuple[Missing, ...] = ()
    message: str | None = None
    manifest: Manifest | None = None  # the one that was checked, when it was found

    def public(self, workflow_id: str) -> dict[str, Any]:
        return {"workflow_id": workflow_id, "status": self.status.value,
                "missing": [m.public() for m in self.missing], "message": self.message}


def _node_info(client: PodClient, node_class: str) -> dict[str, Any] | None:
    """None when the pod does not have the class: ComfyUI answers 200 and ``{}``."""
    reply = client.get_json("/object_info/" + quote(node_class, safe=""))
    if not isinstance(reply, dict):
        raise PodError("malformed")
    if node_class not in reply:
        return None
    if not isinstance(reply[node_class], dict):
        raise PodError("malformed")
    return reply[node_class]


def _model_names(client: PodClient, folder: str) -> set[str]:
    names = client.get_json_or_none("/models/" + quote(folder, safe=""))
    if names is None:
        return set()  # ComfyUI has no such model folder
    if not isinstance(names, list) or not all(isinstance(n, str) for n in names):
        raise PodError("malformed")
    return set(names)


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


def find_missing(client: PodClient, manifest: Manifest) -> tuple[Missing, ...]:
    """Raises ``PodError`` when the pod cannot be read."""
    client.confirm_reachable()
    classes = manifest.node_classes()
    nodes = dict(zip(classes, in_parallel(lambda c: _node_info(client, c), classes), strict=True))
    folders = list(dict.fromkeys(m.folder for m in manifest.models))
    models = dict(zip(folders, in_parallel(lambda f: _model_names(client, f), folders), strict=True))

    missing = [Missing("node", shown(c, client.pod)) for c in classes if nodes[c] is None]
    missing += [Missing("model", shown(m.name, client.pod), shown(m.folder, client.pod))
                for m in manifest.models if m.name not in models[m.folder]]
    for control in manifest.controls:
        if not isinstance(control, SelectControl):
            continue
        info = nodes[manifest.api[control.node]["class_type"]]
        if info is None:
            continue  # already listed as a missing node
        offered = _live_options(info, control.input)
        missing += [Missing("option", o, control.label) for o in control.options if o not in offered]
    return tuple(missing)


def check(client: PodClient, workflow_id: str) -> Readiness:
    state = RemoteReadinessStatus.CHECKING
    manifest: Manifest | None = None
    try:
        found = discover(client)
        manifest = next((m for m in found.manifests if m.id == workflow_id), None)
        if manifest is None:
            if found.incomplete:
                return Readiness(next_readiness(state, ReadinessEvent.CONNECTION_FAILED), message=NOT_ALL_READ)
            return Readiness(next_readiness(state, ReadinessEvent.WORKFLOW_NOT_FOUND), message=NOT_FOUND)
        missing = find_missing(client, manifest)
    except PodError as err:
        return Readiness(next_readiness(state, ReadinessEvent.CONNECTION_FAILED), message=err.message,
                         manifest=manifest)
    event = ReadinessEvent.FOUND_MISSING if missing else ReadinessEvent.PASSED
    return Readiness(next_readiness(state, event), missing, manifest=manifest)
