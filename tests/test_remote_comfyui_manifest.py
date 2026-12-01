"""Remote ComfyUI: the strict manifest parser and the hard limits."""
from __future__ import annotations

import hashlib
import json

import pytest
from remote_comfyui_fakes import (
    LORAS,
    MAX_SEED,
    RATIOS,
    lora_manifest,
    manifest,
    references_manifest,
    resolution_manifest,
)

from backend.remote_comfyui.manifest import MAX_DEPTH, MAX_VALUES, ManifestError, parse_manifest
from backend.remote_comfyui.validation import validate_controls, validate_inputs


def test_parses_a_manifest():
    m = parse_manifest(manifest())
    assert (m.id, m.version, m.title) == ("test-i2v", 1, "Test Image to Video")
    assert [(i.name, i.kind, i.node, i.input, i.min) for i in m.inputs] == [
        ("prompt", "text", "173", "value", 1), ("image", "image", "182", "image", 1)]
    ratio, duration, seed = m.controls
    assert (ratio.type, ratio.options, ratio.default) == ("select", tuple(RATIOS), RATIOS[5])
    assert (duration.type, duration.min, duration.max, duration.default, duration.unit) == ("integer", 1, 15, 5, "s")
    assert (seed.type, seed.min, seed.max) == ("seed", 0, MAX_SEED)
    assert (m.output.kind, m.output.node) == ("video", "119")
    assert m.stages == {"153": "Sampling", "119": "Saving video"}
    assert [(x.folder, x.name) for x in m.models] == [
        ("vae", "video_vae.safetensors"), ("loras", "turbo.safetensors")]
    assert m.node_classes() == sorted({n["class_type"] for n in manifest()["api"].values()})


def test_the_public_form_has_no_graph_and_no_node_ids():
    public = parse_manifest(manifest()).public()
    assert set(public) == {"id", "version", "title", "inputs", "controls", "output_kind", "digest", "loras",
                           "min_files"}
    assert public["min_files"] == 0
    assert public["loras"] is None
    assert public["inputs"] == [{"name": "prompt", "kind": "text", "min": 1, "max": 1, "mention": None},
                                {"name": "image", "kind": "image", "min": 1, "max": 1, "mention": None}]
    assert public["controls"] == [
        {"name": "aspect_ratio", "type": "select", "label": "Aspect ratio", "options": RATIOS, "default": RATIOS[5]},
        {"name": "duration", "type": "integer", "label": "Duration", "unit": "s", "min": 1, "max": 15, "default": 5},
        {"name": "seed", "type": "seed", "label": "Seed", "min": 0, "max": MAX_SEED},
    ]
    assert public["output_kind"] == "video"


def loras(**changes):
    doc = lora_manifest()
    doc["loras"] = {**LORAS, **changes}
    return doc


def strength(**changes):
    return loras(strength={**LORAS["strength"], **changes})


def test_lora_controls_show_their_limits_and_not_their_node():
    parsed = parse_manifest(loras(max=8))
    assert parsed.loras.node == "137"
    assert parsed.public()["loras"] == {"max": 8, "min": -2, "max_strength": 2, "step": 0.05, "default": 1}
    assert "137" not in json.dumps({**parsed.public(), "digest": ""})


def test_the_digest_covers_the_lora_controls():
    digests = {parse_manifest(d).digest for d in (lora_manifest(), loras(max=2), strength(max=1.5))}
    without = lora_manifest()
    del without["loras"]
    assert len(digests | {parse_manifest(without).digest}) == 4


@pytest.mark.parametrize("doc", [
    loras(max=1), loras(max=16), strength(min=-10, max=10), strength(min=0.5, default=0.5), strength(default=2),
    strength(step=4), strength(min=-0.5, max=0.5, default=0.0, step=1),
])
def test_accepts_the_edges_of_every_lora_rule(doc):
    assert parse_manifest(doc).loras is not None


NOT_NUMBERS = [None, True, "1", [], {}, float("nan"), float("inf"), float("-inf"), 10**400, -10**400]


@pytest.mark.parametrize("doc", [
    *[{**lora_manifest(), "loras": v} for v in (None, [], "x", {}, True)],
    loras(extra=1), {**lora_manifest(), "loras": {k: v for k, v in LORAS.items() if k != "max"}},
    *[loras(node=v) for v in ("999", 137, None, "121")],  # 121 is another kind of node
    *[loras(max=v) for v in (0, 17, -1, True, 2.0, "3", None)],
    *[loras(strength=v) for v in (None, [], {}, 1)], strength(extra=1),
    *[strength(**{key: v}) for key in ("min", "max", "step", "default") for v in NOT_NUMBERS],
    strength(min=-10.01), strength(max=10.01), strength(min=2), strength(min=3), strength(default=2.01),
    strength(default=-2.01), strength(step=0), strength(step=-0.1), strength(step=4.01),
])
def test_refuses_bad_lora_controls(doc):
    with pytest.raises(ManifestError, match="loras"):
        parse_manifest(doc)


@pytest.mark.parametrize("name", ["Power Lora Loader", "power lora loader (rgthree)", "LoraLoader"])
def test_refuses_lora_controls_for_any_other_loader(name):
    doc = lora_manifest()
    doc["api"]["137"]["class_type"] = name
    with pytest.raises(ManifestError, match="loras.node"):
        parse_manifest(doc)


@pytest.mark.parametrize("group", ["inputs", "controls"])
@pytest.mark.parametrize("key,refused", [("lora_1", True), ("LoRa_2", True), ("LORA_99", True), ("lora_", True),
                                         ("loras", False)])
def test_nothing_else_may_set_a_lora(group, key, refused):
    doc = lora_manifest()
    doc[group][0].update(node="137", input=key)
    if refused:
        with pytest.raises(ManifestError, match="loras"):
            parse_manifest(doc)
    else:
        parse_manifest(doc)
    doc[group][0].update(node="158", input="lora_1")  # another node
    parse_manifest(doc)


def reordered(value):
    if isinstance(value, dict):
        return {k: reordered(v) for k, v in reversed(value.items())}
    return [reordered(v) for v in value] if isinstance(value, list) else value


def test_the_digest_is_of_the_whole_manifest_as_canonical_json():
    text = json.dumps(manifest(), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    assert "➕" in text
    parsed = parse_manifest(manifest())
    assert parsed.digest == parsed.public()["digest"] == hashlib.sha256(text.encode("utf-8")).hexdigest()


def test_the_order_of_keys_does_not_change_the_digest():
    other = reordered(manifest())
    assert json.dumps(other) != json.dumps(manifest())
    assert parse_manifest(other).digest == parse_manifest(manifest()).digest


def edited(path, value):
    """The manifest with the value at ``path`` replaced (or removed: ``...``)."""
    doc = manifest()
    target = doc
    for key in path[:-1]:
        target = target[key]
    if value is ...:
        del target[path[-1]]
    else:
        target[path[-1]] = value
    return doc


@pytest.mark.parametrize("path,value", [
    (("api", "115", "inputs", "megapixels"), 0.8),
    (("api", "173", "_meta", "title"), "Other"),
    (("controls", 1, "max"), 14),
    (("controls", 2, "max"), 2**53 - 2),
    (("models", 1, "name"), "other.safetensors"),
])
def test_any_one_difference_changes_the_digest(path, value):
    assert parse_manifest(edited(path, value)).digest != parse_manifest(manifest()).digest


@pytest.mark.parametrize("value", ["\ud800", {"\ud800": 1}, float("inf"), float("nan")])
def test_refuses_a_graph_with_a_value_that_is_not_json(value):
    with pytest.raises(ManifestError, match="api"):
        parse_manifest(edited(("api", "173", "inputs", "value"), value))


def nested(depth):
    value = 1
    for i in range(depth):
        value = [value] if i % 2 else {"a": value}
    return value


def test_the_graph_has_a_limit_on_nesting_that_never_recurses():
    inside = 3  # a value is inside api, its node and "inputs"
    parse_manifest(edited(("api", "173", "inputs", "value"), nested(MAX_DEPTH - inside)))
    for depth in (MAX_DEPTH - inside + 1, 200_000):
        with pytest.raises(ManifestError, match="nested"):
            parse_manifest(edited(("api", "173", "inputs", "value"), nested(depth)))


@pytest.mark.parametrize("many", [lambda n: [0] * n, lambda n: {str(i): 0 for i in range(n)},
                                  lambda n: [[0] * 9] * (n // 10)], ids=["list", "object", "nested"])
def test_the_graph_has_a_limit_on_its_number_of_values(many):
    parse_manifest(edited(("api", "173", "inputs", "value"), many(MAX_VALUES - 1000)))
    with pytest.raises(ManifestError, match="values"):
        parse_manifest(edited(("api", "173", "inputs", "value"), many(MAX_VALUES)))


BAD = [
    (("schema",), 2), (("schema",), True), (("schema",), "1"), (("schema",), 1.0),
    (("id",), ""), (("id",), "Has Space"), (("id",), "../x"), (("id",), "a" * 65), (("id",), 5),
    (("version",), 0), (("version",), True), (("version",), 1.5),
    (("title",), ""), (("title",), "  "), (("title",), "x" * 500), (("title",), "a\nb"), (("title",), "\ud800"),
    (("surprise",), 1),
    (("api",), {}), (("api",), []), (("api",), {str(i): {"class_type": "A", "inputs": {}} for i in range(2000)}),
    (("api", "115"), "x"), (("api", "115", "class_type"), ""), (("api", "115", "class_type"), "\ud800"),
    (("api", "115", "class_type"), ...), (("api", "115", "inputs"), []),
    (("inputs",), {}), (("inputs", 0), 7), (("inputs", 0, "extra"), 1),
    (("inputs", 0, "name"), "__proto__"), (("inputs", 0, "name"), "image"), (("inputs", 0, "name"), "seed"),
    (("inputs", 0, "kind"), "latent"), (("inputs", 0, "kind"), ["text"]), (("inputs", 0, "kind"), "image"),
    (("inputs", 0, "min"), True), (("inputs", 0, "min"), 2), (("inputs", 1, "max"), 2), (("inputs", 0, "max"), ...),
    (("inputs", 0, "node"), "999"), (("inputs", 0, "node"), 173), (("inputs", 0, "input"), "nope"),
    (("inputs", 0, "input"), ["value"]),
    (("controls",), None), (("controls", 0, "type"), "float"), (("controls", 0, "type"), {}),
    (("controls", 0, "name"), "duration"), (("controls", 0, "label"), ...),
    (("controls", 0, "node"), "999"), (("controls", 0, "input"), "nope"), (("controls", 0, "min"), 1),
    (("controls", 0, "options"), []), (("controls", 0, "options"), "abc"), (("controls", 0, "options"), [1]),
    (("controls", 0, "options"), [RATIOS[5], RATIOS[5]]),
    (("controls", 0, "options"), [RATIOS[5], *map(str, range(5000))]),
    (("controls", 0, "default"), "5:4"), (("controls", 0, "default"), ...),
    (("controls", 1, "min"), 16), (("controls", 1, "default"), 16), (("controls", 1, "default"), 0),
    (("controls", 1, "default"), True), (("controls", 1, "max"), 15.0), (("controls", 1, "max"), 2**53),
    (("controls", 1, "unit"), 5), (("controls", 1, "options"), ["x"]),
    (("controls", 2, "min"), -1), (("controls", 2, "max"), 2**53), (("controls", 2, "default"), 1),
    (("output",), None), (("output", "kind"), "audio"), (("output", "node"), "999"), (("output", "extra"), 1),
    (("stages",), []), (("stages", "999"), "x"), (("stages", "153"), 5),
    (("models",), {}), (("models", 0, "folder"), "../etc"), (("models", 0, "folder"), ".."),
    (("models", 0, "folder"), "a/b"), (("models", 0, "name"), ""), (("models", 0, "hash"), "x"),
    (("models", 1), {"folder": "vae", "name": "video_vae.safetensors"}),
]


@pytest.mark.parametrize("path,value", BAD, ids=[f"{'.'.join(map(str, p))}-{i}" for i, (p, _) in enumerate(BAD)])
def test_refuses_a_bad_manifest_with_a_short_printable_reason(path, value):
    with pytest.raises(ManifestError) as err:
        parse_manifest(edited(path, value))
    assert 0 < len(str(err.value)) < 200
    assert str(err.value).isprintable()


def test_refuses_more_stages_than_a_job_record_keeps():
    api = {**manifest()["api"], **{f"s{i}": {"class_type": "A", "inputs": {}} for i in range(65)}}
    with pytest.raises(ManifestError, match="stages has more than 64"):
        parse_manifest(manifest(api=api, stages={f"s{i}": "Stage" for i in range(65)}))


@pytest.mark.parametrize("doc", [None, [], "x", 5, True, {}])
def test_refuses_what_is_not_a_manifest(doc):
    with pytest.raises(ManifestError):
        parse_manifest(doc)


@pytest.mark.parametrize("key", list(manifest()))
def test_every_section_is_required(key):
    doc = manifest()
    del doc[key]
    with pytest.raises(ManifestError, match=key):
        parse_manifest(doc)


def test_refuses_two_fields_that_set_the_same_node_input():
    doc = manifest()
    doc["controls"][1].update(node="154", input="noise_seed")
    with pytest.raises(ManifestError, match="same node input"):
        parse_manifest(doc)


# === several files per input ================================================

def test_inputs_of_different_kinds_share_one_list_of_references():
    public = parse_manifest(references_manifest()).public()
    assert public["min_files"] == 1
    assert public["inputs"][1:] == [
        {"name": "sounds", "kind": "audio", "min": 0, "max": 3, "mention": "<Audio {n}>"},
        {"name": "clips", "kind": "video", "min": 0, "max": 3, "mention": "<Video {n}>"},
        {"name": "images", "kind": "image", "min": 0, "max": 9, "mention": "<Picture {n}>"}]
    parse_manifest(references_manifest(min_files=15))


def references(index=3, **changes):
    """``references_manifest`` with one input changed: 1 audio, 2 video, 3 image. None removes a field."""
    doc = references_manifest()
    doc["inputs"][index] = {k: v for k, v in {**doc["inputs"][index], **changes}.items() if v is not None}
    return doc


def other_class():
    doc = references_manifest()
    doc["api"]["200"]["class_type"] = "MiniMaxH3ReferencePack2"
    return doc


def control_on_the_list():
    doc = references_manifest()
    doc["controls"][1].update(node="200", input="references_json")
    return doc


@pytest.mark.parametrize("doc,reason", [
    (references(max=10), "max"), (references(1, max=4), "max"), (references(2, max=4), "max"),
    (references(min=10), "min"),
    (references(**{"as": "list"}), "as"), (references(**{"as": None}), "max"),
    (references(**{"as": None, "max": 1, "mention": None}), "same node input"),
    (references(0, **{"as": "references"}), "as"), (references(input="prompt_provider"), "input"),
    (references(node="182", input="image"), "node"), (other_class(), "node"), (control_on_the_list(), "same node input"),
    (references(kind="video", max=3), "kind"), (references(mention="<Picture 1>"), "mention"),
    (references_manifest(min_files=16), "min_files"), (references_manifest(min_files=-1), "min_files"),
    (references_manifest(min_files=True), "min_files"), (manifest(min_files=2), "min_files"),
])
def test_refuses_any_other_list(doc, reason):
    with pytest.raises(ManifestError, match=reason):
        parse_manifest(doc)


def test_a_mention_is_optional_and_one_file_needs_no_number():
    parse_manifest(references(mention=None))
    parse_manifest(references(max=1, mention="<Picture 1>"))


# === select options that are numbers in the graph ===========================

def test_the_numbers_of_a_select_stay_in_the_backend():
    parsed = parse_manifest(resolution_manifest())
    assert parsed.controls[-1].values == (0.4, 0.7, 1.0)
    assert parsed.public()["controls"][-1] == {
        "name": "resolution", "type": "select", "label": "Resolution", "options": ["0.4 MP", "0.7 MP", "1 MP"],
        "default": "0.7 MP"}


@pytest.mark.parametrize("values", [
    None, 0.4, "abc", [], [0.4, 0.7], [0.4, 0.7, 1, 2], [0.4, 0.7, 0.7], [0.4, 1, 1.0], [0.4, 0.7, True],
    [0.4, 0.7, "1"], [0.4, 0.7, None], [0.4, 0.7, float("nan")], [0.4, 0.7, float("inf")], [0.4, 0.7, 10**400],
])
def test_refuses_numbers_that_do_not_match_the_options(values):
    with pytest.raises(ManifestError, match="values"):
        parse_manifest(resolution_manifest(values=values))


# === limits =================================================================

GOOD = {"aspect_ratio": RATIOS[0], "duration": 5, "seed": 7}
HUGE = 10**400


def control_errors(**values):
    return [(i.field, i.code) for i in validate_controls(parse_manifest(manifest()), {**GOOD, **values})]


@pytest.mark.parametrize("ratio", RATIOS)
def test_accepts_every_declared_option(ratio):
    assert control_errors(aspect_ratio=ratio) == []


@pytest.mark.parametrize("value", ["5:4", "1:1", "", "1:1 (square)", RATIOS[0] + " ", 1, True, None, [RATIOS[0]], {}])
def test_refuses_any_other_option(value):
    assert control_errors(aspect_ratio=value) == [("aspect_ratio", "not_an_option")]


@pytest.mark.parametrize("value", [1, 5, 15])
def test_accepts_whole_seconds_in_range(value):
    assert control_errors(duration=value) == []


@pytest.mark.parametrize("value,code", [
    (0, "out_of_range"), (16, "out_of_range"), (-1, "out_of_range"), (HUGE, "out_of_range"),
    (1.5, "not_an_integer"), (5.0, "not_an_integer"), (True, "not_an_integer"), (False, "not_an_integer"),
    ("5", "not_an_integer"), ("", "not_an_integer"), (None, "not_an_integer"), ([5], "not_an_integer"),
    (float("nan"), "not_an_integer"),
])
def test_refuses_any_other_duration(value, code):
    assert control_errors(duration=value) == [("duration", code)]


@pytest.mark.parametrize("value", [0, 1, 2**53 - 1])
def test_accepts_a_fixed_seed_in_range(value):
    assert control_errors(seed=value) == []


@pytest.mark.parametrize("value,code", [
    (-1, "out_of_range"), (2**53, "out_of_range"), (True, "not_an_integer"), (1.0, "not_an_integer"),
    ("7", "not_an_integer"),
])
def test_refuses_any_other_seed(value, code):
    assert control_errors(seed=value) == [("seed", code)]


def test_a_null_or_absent_seed_means_random_but_other_controls_must_be_sent():
    m = parse_manifest(manifest())
    assert control_errors(seed=None) == []
    assert validate_controls(m, {"aspect_ratio": RATIOS[0], "duration": 5}) == []
    assert [(i.field, i.code) for i in validate_controls(m, {})] == [
        ("aspect_ratio", "required"), ("duration", "required")]


def test_refuses_unknown_controls_and_changes_nothing():
    values = {**GOOD, "duration": 99, "megapixels": 2}
    before = dict(values)
    issues = validate_controls(parse_manifest(manifest()), values)
    assert [(i.field, i.code) for i in issues] == [("duration", "out_of_range"), ("megapixels", "unknown")]
    assert "1 to 15" in issues[0].message
    assert values == before


@pytest.mark.parametrize("values", [None, [], "x", 5])
def test_refuses_values_that_are_not_an_object(values):
    m = parse_manifest(manifest())
    assert [i.code for i in validate_controls(m, values)] == ["invalid"]
    assert [i.code for i in validate_inputs(m, values)] == ["invalid"]


def test_inputs_must_be_known_present_and_text():
    m = parse_manifest(manifest())

    def errors(**values):
        return [(i.field, i.code) for i in validate_inputs(m, values)]

    assert errors(prompt="A café \U0001f600", image="/outputs/a.png") == []
    assert errors() == [("prompt", "required"), ("image", "required")]
    assert errors(prompt=" \n", image="") == [("prompt", "required"), ("image", "required")]
    assert errors(prompt=5, image=["/outputs/a.png"]) == [("prompt", "invalid"), ("image", "invalid")]
    assert errors(prompt="x", image="y", video="z") == [("video", "unknown")]


def test_an_optional_input_may_be_left_out():
    doc = manifest()
    doc["inputs"][1]["min"] = 0
    m = parse_manifest(doc)
    assert validate_inputs(m, {"prompt": "x"}) == []
    assert validate_inputs(m, {"prompt": "x", "image": None}) == []
