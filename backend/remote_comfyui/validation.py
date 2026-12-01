"""Pure checks of a run's values against a manifest's hard limits.

A value outside its limits is an issue; nothing is converted, rounded or
clamped. These checks are the authority: the block repeats them only to show
the problem next to the field.
"""
from __future__ import annotations

from collections.abc import Collection, Iterable
from dataclasses import dataclass
from typing import Any, assert_never

from backend.remote_comfyui.manifest import Control, Input, IntegerControl, Manifest, SeedControl, SelectControl


@dataclass(frozen=True)
class Issue:
    field: str
    code: str  # required, unknown, invalid, not_an_option, not_an_integer, out_of_range, too_many, duplicate
    message: str


def _not_an_object(what: str) -> list[Issue]:
    return [Issue("", "invalid", f"Send the {what} as an object of names and values.")]


def _unknown(values: dict[str, Any], known: Iterable[str]) -> list[Issue]:
    names = set(known)
    return [Issue(name, "unknown", "This workflow has no such setting.") for name in values if name not in names]


def files_of(value: Any) -> list[Any]:
    """The files in a file input's value: none, one or a list."""
    if value is None:
        return []
    return value if isinstance(value, list) else [value]


def _check_files(spec: Input, files: list[Any], pending: bool) -> Issue | None:
    """For an input that takes several files."""
    if not all(isinstance(file, str) for file in files):
        return Issue(spec.name, "invalid", f"The {spec.kind} input must be one file or a list of files.")
    if len(files) > spec.max:
        return Issue(spec.name, "too_many", f"This workflow takes at most {spec.max} {spec.kind} files.")
    if len(files) < spec.min and not pending:
        count = "one" if spec.min == 1 else spec.min
        return Issue(spec.name, "required",
                     f"This workflow needs at least {count} {spec.kind} file{'' if spec.min == 1 else 's'}.")
    return None


def _check_min_files(manifest: Manifest, values: dict[str, Any], pending: Collection[str]) -> list[Issue]:
    specs = [spec for spec in manifest.inputs if spec.kind != "text"]
    total = sum(len(files_of(values.get(spec.name))) for spec in specs)
    if total >= manifest.min_files or any(spec.name in pending for spec in specs):
        return []
    *others, last = [spec.kind for spec in specs]
    kinds = f"{', '.join(others)} or {last}" if others else last
    count, end = ("one", "") if manifest.min_files == 1 else (manifest.min_files, "s")
    return [Issue("", "required", f"This workflow needs at least {count} {kinds} file{end}.")]


def validate_inputs(manifest: Manifest, values: Any, pending: Collection[str] = ()) -> list[Issue]:
    """``values``: input name to its text, or its media reference (or a list
    of them when it takes several). An input that is absent or null was not
    provided, which is fine for one in ``pending``: its value comes later."""
    if not isinstance(values, dict):
        return _not_an_object("inputs")
    issues = []
    for spec in manifest.inputs:
        value = values.get(spec.name)
        if spec.max > 1:
            issue = _check_files(spec, files_of(value), spec.name in pending)
            if issue is not None:
                issues.append(issue)
        elif value is not None and not isinstance(value, str):
            issues.append(Issue(spec.name, "invalid", f"The {spec.kind} input must be one text value."))
        elif spec.min > 0 and spec.name not in pending and (value is None or not value.strip()):
            issues.append(Issue(spec.name, "required", f"This workflow needs the {spec.kind} input."))
    issues += _check_min_files(manifest, values, pending)
    return issues + _unknown(values, (i.name for i in manifest.inputs))


def validate_controls(manifest: Manifest, values: Any) -> list[Issue]:
    """``values``: control name to value. Every control must be sent, except
    that a seed that is absent or null is a random one."""
    if not isinstance(values, dict):
        return _not_an_object("settings")
    issues = []
    for control in manifest.controls:
        if control.name in values:
            issue = _check(control, values[control.name])
        elif isinstance(control, SeedControl):
            issue = None
        else:
            issue = Issue(control.name, "required", f"{control.label} is required.")
        if issue is not None:
            issues.append(issue)
    return issues + _unknown(values, (c.name for c in manifest.controls))


def _check(control: Control, value: Any) -> Issue | None:
    match control:
        case SelectControl():
            if isinstance(value, str) and value in control.options:
                return None
            return Issue(control.name, "not_an_option", f"{control.label} must be one of the listed options.")
        case IntegerControl():
            return _check_integer(control, value)
        case SeedControl():
            return None if value is None else _check_integer(control, value)
        case _:
            assert_never(control)


def _check_integer(control: IntegerControl | SeedControl, value: Any) -> Issue | None:
    message = f"{control.label} must be a whole number from {control.min} to {control.max}."
    if type(value) is not int:  # a bool is an int in Python, not here
        return Issue(control.name, "not_an_integer", message)
    if not control.min <= value <= control.max:
        return Issue(control.name, "out_of_range", message)
    return None


def validate_loras(manifest: Manifest, available: Collection[str], values: Any) -> list[Issue]:
    """``values``: a list of {"name", "strength"}. A name must be exactly one
    of ``available``: the node matches any other name loosely."""
    limits = manifest.loras
    if not isinstance(values, list):
        return [Issue("", "invalid", "Send the LoRAs as a list.")]
    if limits is None:
        return [Issue("", "unknown", "This workflow does not take LoRAs.")] if values else []
    if len(values) > limits.max:
        return [Issue("", "too_many", f"This workflow takes at most {limits.max} LoRAs.")]
    issues = []
    used: set[str] = set()
    for i, value in enumerate(values):
        label = f"LoRA {i + 1}"
        if not isinstance(value, dict) or set(value) - {"name", "strength"}:
            issues.append(Issue("", "invalid", f"{label} must have only a name and a strength."))
            continue
        name, strength = value.get("name"), value.get("strength")
        if not isinstance(name, str) or name not in available:
            issues.append(Issue(f"{i}.name", "not_an_option",
                                f"{label} is not on the pod, or this workflow does not let you choose it. "
                                "Refresh the LoRAs and choose another one."))
        elif name in used:
            issues.append(Issue(f"{i}.name", "duplicate", f"{label} is already in the list."))
        else:
            used.add(name)
        # A bool is an int in Python, not here. The comparison also refuses NaN and the infinities.
        if type(strength) not in (int, float) or not limits.min <= strength <= limits.max_strength:
            issues.append(Issue(f"{i}.strength", "out_of_range",
                                f"{label}: the strength must be a number from {limits.min} to "
                                f"{limits.max_strength}."))
    return issues
