"""Pure checks of a run's values against a manifest's hard limits.

A value outside its limits is an issue; nothing is converted, rounded or
clamped. These checks are the authority: the block repeats them only to show
the problem next to the field.
"""
from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any, assert_never

from backend.remote_comfyui.manifest import Control, IntegerControl, Manifest, SeedControl, SelectControl


@dataclass(frozen=True)
class Issue:
    field: str
    code: str  # required, unknown, invalid, not_an_option, not_an_integer, out_of_range
    message: str


def _not_an_object(what: str) -> list[Issue]:
    return [Issue("", "invalid", f"Send the {what} as an object of names and values.")]


def _unknown(values: dict[str, Any], known: Iterable[str]) -> list[Issue]:
    names = set(known)
    return [Issue(name, "unknown", "This workflow has no such setting.") for name in values if name not in names]


def validate_inputs(manifest: Manifest, values: Any) -> list[Issue]:
    """``values``: input name to its text, or its media reference. An input
    that is absent or null was not provided."""
    if not isinstance(values, dict):
        return _not_an_object("inputs")
    issues = []
    for spec in manifest.inputs:
        value = values.get(spec.name)
        if value is not None and not isinstance(value, str):
            issues.append(Issue(spec.name, "invalid", f"The {spec.kind} input must be one text value."))
        elif spec.required and (value is None or not value.strip()):
            issues.append(Issue(spec.name, "required", f"This workflow needs the {spec.kind} input."))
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
