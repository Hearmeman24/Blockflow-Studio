"""The strict parser for a workflow's label file (schema 1).

A manifest says what BlockFlow may set in the API graph it embeds, and the
hard limits for each value. It comes from the pod, so it is untrusted: an
unknown key, a wrong type, a count over its limit, or a node or input that is
not in ``api`` refuses the whole manifest. Reasons name the place in the
manifest and never repeat its content.
"""
from __future__ import annotations

import hashlib
import json
import re
import sys
import unicodedata
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any, Literal, NoReturn

SCHEMA = 1
MAX_SAFE_INTEGER = 2**53 - 1  # the largest integer a browser keeps exact
MAX_NODES = 500
MAX_CLASSES = 100
MAX_VALUES = 20_000  # in api, at every level
MAX_DEPTH = 32  # of lists and objects in api, with api itself
MAX_FIELDS = 16
MAX_OPTIONS = 200
MAX_MODELS = 100
MAX_STAGES = 64  # a job record keeps them, so a restart needs no graph
MAX_LABEL = 120
MAX_MENTION = 40
MAX_NAME = 300  # option, node class, node input and model names

LORA_CLASS = "Power Lora Loader (rgthree)"  # the only supported loader
MAX_LORAS = 16
MAX_LORA_STRENGTH = 10

# The only node input that takes a list of files, and how many of each kind.
REFERENCES = "references"
REFERENCES_CLASS, REFERENCES_INPUT = "MiniMaxH3ReferencePack", "references_json"
MAX_REFERENCES = {"image": 9, "video": 3, "audio": 3}

# One of each kind at most: the block has one input port per kind.
INPUT_KINDS = ("text", "image", "video", "audio")
OUTPUT_KINDS = ("image", "video")

_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")
_FIELD_NAME = re.compile(r"[a-z][a-z0-9_]{0,63}")
_NODE_ID = re.compile(r"[0-9A-Za-z_:.-]{1,64}")
_FOLDER = re.compile(r"[0-9A-Za-z_][0-9A-Za-z_.-]{0,63}")


class ManifestError(ValueError):
    """A short reason that is safe to show."""


@dataclass(frozen=True)
class Input:
    name: str
    kind: str
    node: str
    input: str
    min: int  # 0: optional
    max: int  # how many files; a prompt is one
    mention: str | None = None  # how a prompt names a file: "<Picture {n}>", {n} being its number in its kind
    references: bool = False  # its files go in the node's list of references


@dataclass(frozen=True)
class SelectControl:
    name: str
    label: str
    node: str
    input: str
    options: tuple[str, ...]
    default: str
    values: tuple[float, ...] | None = None  # the number each option sends to the graph, instead of its text
    type: Literal["select"] = "select"

    def graph_value(self, option: str) -> str | float:
        return option if self.values is None else self.values[self.options.index(option)]

    def public(self) -> dict[str, Any]:
        return {"options": list(self.options), "default": self.default}


@dataclass(frozen=True)
class IntegerControl:
    name: str
    label: str
    node: str
    input: str
    min: int
    max: int
    default: int
    unit: str | None
    type: Literal["integer"] = "integer"

    def public(self) -> dict[str, Any]:
        return {"min": self.min, "max": self.max, "default": self.default, "unit": self.unit}


@dataclass(frozen=True)
class SeedControl:
    name: str
    label: str
    node: str
    input: str
    min: int
    max: int
    type: Literal["seed"] = "seed"

    def public(self) -> dict[str, Any]:
        return {"min": self.min, "max": self.max}


Control = SelectControl | IntegerControl | SeedControl


@dataclass(frozen=True)
class Output:
    kind: str
    node: str


@dataclass(frozen=True)
class Model:
    folder: str
    name: str


@dataclass(frozen=True)
class Loras:
    """The LoRAs a user may add to one node, and the limits of their strength."""

    node: str
    max: int
    min: float
    max_strength: float
    step: float  # only for the block's field
    default: float

    def public(self) -> dict[str, Any]:
        return {"max": self.max, "min": self.min, "max_strength": self.max_strength, "step": self.step,
                "default": self.default}


@dataclass(frozen=True)
class Manifest:
    id: str
    version: int
    title: str
    api: Mapping[str, Any]
    inputs: tuple[Input, ...]
    controls: tuple[Control, ...]
    output: Output
    stages: Mapping[str, str]
    models: tuple[Model, ...]
    loras: Loras | None
    min_files: int  # in all the file inputs together
    digest: str  # changes when anything in the manifest does, api included

    def node_classes(self) -> list[str]:
        return sorted({node["class_type"] for node in self.api.values()})

    def public(self) -> dict[str, Any]:
        """What the block needs: no graph and no node ids."""
        return {
            "id": self.id, "version": self.version, "title": self.title,
            "inputs": [{"name": i.name, "kind": i.kind, "min": i.min, "max": i.max, "mention": i.mention}
                       for i in self.inputs],
            "controls": [{"name": c.name, "type": c.type, "label": c.label, **c.public()} for c in self.controls],
            "min_files": self.min_files,
            "output_kind": self.output.kind,
            "digest": self.digest,
            "loras": self.loras.public() if self.loras else None,
        }


def _fail(where: str, problem: str) -> NoReturn:
    raise ManifestError(f"{where} {problem}.")


def _object(value: Any, where: str, required: Iterable[str], optional: Iterable[str] = ()) -> dict[str, Any]:
    if not isinstance(value, dict):
        _fail(where, "must be an object")
    required = tuple(required)
    for key in required:
        if key not in value:
            _fail(f"{where}: {key}", "is missing")
    if set(value) - set(required) - set(optional):
        _fail(where, "has a field this version of BlockFlow does not know")
    return value


def _list(value: Any, where: str, limit: int) -> list[Any]:
    if not isinstance(value, list):
        _fail(where, "must be a list")
    if len(value) > limit:
        _fail(where, f"has more than {limit} entries")
    return value


def _text(value: Any, where: str, limit: int) -> str:
    if not isinstance(value, str) or not value.strip():
        _fail(where, "must be text")
    if len(value) > limit:
        _fail(where, f"is longer than {limit} characters")
    # Control characters, line separators and lone surrogates (not valid UTF-8).
    if any(unicodedata.category(ch) in ("Cc", "Cs", "Zl", "Zp") for ch in value):
        _fail(where, "has characters that are not allowed")
    return value


def _match(value: Any, where: str, pattern: re.Pattern[str]) -> str:
    if not isinstance(value, str) or not pattern.fullmatch(value):
        _fail(where, "is not a valid name")
    return value


def _choice(value: Any, where: str, allowed: tuple[str, ...]) -> str:
    if not isinstance(value, str) or value not in allowed:
        _fail(where, f"must be one of {', '.join(allowed)}")
    return value


def _integer(value: Any, where: str, low: int, high: int) -> int:
    if type(value) is not int:  # a bool is an int in Python, not here
        _fail(where, "must be a whole number")
    if not low <= value <= high:
        _fail(where, "is out of range")
    return value


def _unique(values: list[Any], where: str) -> None:
    if len(set(values)) != len(values):
        _fail(where, "must not repeat")


def _check_structure(value: Any) -> None:
    """Without recursion, and it stops as soon as there are too many values."""
    left = MAX_VALUES
    waiting = [(value, 1)]
    while waiting:
        item, depth = waiting.pop()
        if not isinstance(item, dict | list):
            continue
        if depth > MAX_DEPTH:
            _fail("api", f"is nested more than {MAX_DEPTH} levels deep")
        left -= len(item)
        if left < 0:
            _fail("api", f"has more than {MAX_VALUES} values")
        waiting.extend((child, depth + 1) for child in (item.values() if isinstance(item, dict) else item))


def _api(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or not value:
        _fail("api", "must be a workflow in ComfyUI's API format")
    if len(value) > MAX_NODES:
        _fail("api", f"has more than {MAX_NODES} nodes")
    _check_structure(value)
    for node_id, node in value.items():
        _match(node_id, "api: a node id", _NODE_ID)
        if not isinstance(node, dict) or not isinstance(node.get("inputs"), dict):
            _fail("api", "has a node without inputs")
        _text(node.get("class_type"), "api: class_type", MAX_NAME)
    if len({node["class_type"] for node in value.values()}) > MAX_CLASSES:
        _fail("api", f"uses more than {MAX_CLASSES} kinds of node")
    return value


def _node(value: Any, where: str, api: dict[str, Any]) -> str:
    if not isinstance(value, str) or value not in api:
        _fail(where, "is not a node in api")
    return value


def _target(doc: dict[str, Any], where: str, api: dict[str, Any]) -> dict[str, str]:
    node = _node(doc["node"], f"{where}.node", api)
    name = doc["input"]
    if not isinstance(name, str) or name not in api[node]["inputs"]:
        _fail(f"{where}.input", "is not an input of that node in api")
    return {"node": node, "input": _text(name, f"{where}.input", MAX_NAME)}


def _input(value: Any, where: str, api: dict[str, Any]) -> Input:
    doc = _object(value, where, ("name", "kind", "node", "input", "min", "max"), ("mention", "as"))
    kind = _choice(doc["kind"], f"{where}.kind", INPUT_KINDS)
    target = _target(doc, where, api)
    references = "as" in doc
    if references:
        _choice(doc["as"], f"{where}.as", (REFERENCES,))
        if kind == "text":
            _fail(f"{where}.as", "is only for a file")
        if api[target["node"]]["class_type"] != REFERENCES_CLASS:
            _fail(f"{where}.node", f"must be a {REFERENCES_CLASS} node")
        if target["input"] != REFERENCES_INPUT:
            _fail(f"{where}.input", f"must be {REFERENCES_INPUT}")
    # Any other graph input takes one file.
    most = _integer(doc["max"], f"{where}.max", 1, MAX_REFERENCES[kind] if references else 1)
    least = _integer(doc["min"], f"{where}.min", 0, most)
    mention = doc.get("mention")
    if mention is not None:
        if kind == "text":
            _fail(f"{where}.mention", "is only for a file")
        _text(mention, f"{where}.mention", MAX_MENTION)
        if most > 1 and "{n}" not in mention:
            _fail(f"{where}.mention", "needs {n}, the number of the file")
    return Input(name=_match(doc["name"], f"{where}.name", _FIELD_NAME), kind=kind, min=least, max=most,
                 mention=mention, references=references, **target)


_CONTROL_FIELDS = {
    "select": (("options", "default"), ("values",)),
    "integer": (("min", "max", "default"), ("unit",)),
    "seed": (("min", "max"), ()),
}


def _control(value: Any, where: str, api: dict[str, Any]) -> Control:
    if not isinstance(value, dict):
        _fail(where, "must be an object")
    kind = _choice(value.get("type"), f"{where}.type", tuple(_CONTROL_FIELDS))
    required, optional = _CONTROL_FIELDS[kind]
    doc = _object(value, where, ("name", "type", "label", "node", "input", *required), optional)
    common = {"name": _match(doc["name"], f"{where}.name", _FIELD_NAME),
              "label": _text(doc["label"], f"{where}.label", MAX_LABEL), **_target(doc, where, api)}
    if kind == "select":
        options = [_text(o, f"{where}.options", MAX_NAME)
                   for o in _list(doc["options"], f"{where}.options", MAX_OPTIONS)]
        _unique(options, f"{where}.options")
        if doc["default"] not in options:
            _fail(f"{where}.default", "must be one of the options")
        values = None
        if "values" in doc:
            values = [_number(v, f"{where}.values", -sys.float_info.max, sys.float_info.max)
                      for v in _list(doc["values"], f"{where}.values", MAX_OPTIONS)]
            _unique(values, f"{where}.values")
            if len(values) != len(options):
                _fail(f"{where}.values", "must have one number for each option")
        return SelectControl(**common, options=tuple(options), default=doc["default"],
                             values=None if values is None else tuple(values))
    lowest = 0 if kind == "seed" else -MAX_SAFE_INTEGER
    low = _integer(doc["min"], f"{where}.min", lowest, MAX_SAFE_INTEGER)
    high = _integer(doc["max"], f"{where}.max", low, MAX_SAFE_INTEGER)
    if kind == "seed":
        return SeedControl(**common, min=low, max=high)
    unit = doc.get("unit")
    return IntegerControl(**common, min=low, max=high,
                          default=_integer(doc["default"], f"{where}.default", low, high),
                          unit=None if unit is None else _text(unit, f"{where}.unit", 16))


def _model(value: Any, where: str) -> Model:
    doc = _object(value, where, ("folder", "name"))
    return Model(folder=_match(doc["folder"], f"{where}.folder", _FOLDER),
                 name=_text(doc["name"], f"{where}.name", MAX_NAME))


def is_lora_key(key: str) -> bool:
    """As the node itself decides which of its inputs are LoRAs."""
    return key.upper().startswith("LORA_")


def _number(value: Any, where: str, low: float, high: float) -> float:
    if type(value) not in (int, float):
        _fail(where, "must be a number")
    if not low <= value <= high:  # also NaN and the infinities
        _fail(where, "is out of range")
    return value


def _loras(value: Any, api: dict[str, Any], fields: Iterable[Input | Control]) -> Loras:
    doc = _object(value, "loras", ("node", "max", "strength"))
    node = _node(doc["node"], "loras.node", api)
    if api[node]["class_type"] != LORA_CLASS:
        _fail("loras.node", f"must be a {LORA_CLASS} node")
    if any(f.node == node and is_lora_key(f.input) for f in fields):
        _fail("loras.node", "has a LoRA that an input or a control also sets")
    strength = _object(doc["strength"], "loras.strength", ("min", "max", "step", "default"))
    low, high = (_number(strength[key], f"loras.strength.{key}", -MAX_LORA_STRENGTH, MAX_LORA_STRENGTH)
                 for key in ("min", "max"))
    if low >= high:
        _fail("loras.strength.min", "must be below max")
    step = _number(strength["step"], "loras.strength.step", 0, high - low)
    if step == 0:
        _fail("loras.strength.step", "must be more than 0")
    return Loras(node=node, max=_integer(doc["max"], "loras.max", 1, MAX_LORAS), min=low, max_strength=high,
                 step=step, default=_number(strength["default"], "loras.strength.default", low, high))


def _digest(doc: dict[str, Any]) -> str:
    try:
        text = json.dumps(doc, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
        return hashlib.sha256(text.encode("utf-8")).hexdigest()
    except ValueError:  # an infinite number (1e999), or a lone surrogate; everything but api is checked by now
        _fail("api", "has a value that is not valid JSON")


def parse_manifest(value: Any) -> Manifest:
    doc = _object(value, "blockflow", ("schema", "id", "version", "title", "api", "inputs", "controls", "output",
                                       "stages", "models"), ("loras", "min_files"))
    if type(doc["schema"]) is not int or doc["schema"] != SCHEMA:
        _fail("schema", f"must be {SCHEMA}")
    api = _api(doc["api"])
    inputs = tuple(_input(v, f"inputs[{i}]", api)
                   for i, v in enumerate(_list(doc["inputs"], "inputs", MAX_FIELDS)))
    controls = tuple(_control(v, f"controls[{i}]", api)
                     for i, v in enumerate(_list(doc["controls"], "controls", MAX_FIELDS)))
    _unique([i.kind for i in inputs], "inputs: kind")
    fields = [*inputs, *controls]
    _unique([f.name for f in fields], "inputs and controls: name")
    # The inputs that share a list of references are one target.
    lists = {(i.node, i.input) for i in inputs if i.references}
    others = [(f.node, f.input) for f in (*(i for i in inputs if not i.references), *controls)]
    if len({*lists, *others}) != len(lists) + len(others):
        _fail("inputs and controls", "set the same node input twice")

    output = _object(doc["output"], "output", ("kind", "node"))
    stages = doc["stages"]
    if not isinstance(stages, dict):
        _fail("stages", "must be an object")
    if len(stages) > MAX_STAGES:
        _fail("stages", f"has more than {MAX_STAGES} entries")
    models = tuple(_model(v, f"models[{i}]") for i, v in enumerate(_list(doc["models"], "models", MAX_MODELS)))
    _unique(list(models), "models")
    return Manifest(
        id=_match(doc["id"], "id", _ID),
        version=_integer(doc["version"], "version", 1, MAX_SAFE_INTEGER),
        title=_text(doc["title"], "title", MAX_LABEL),
        api=api, inputs=inputs, controls=controls,
        output=Output(kind=_choice(output["kind"], "output.kind", OUTPUT_KINDS),
                      node=_node(output["node"], "output.node", api)),
        stages={_node(k, "stages: a key", api): _text(v, "stages: a label", MAX_LABEL) for k, v in stages.items()},
        models=models,
        loras=_loras(doc["loras"], api, fields) if "loras" in doc else None,
        min_files=_integer(doc.get("min_files", 0), "min_files", 0, sum(i.max for i in inputs if i.kind != "text")),
        digest=_digest(doc),
    )
