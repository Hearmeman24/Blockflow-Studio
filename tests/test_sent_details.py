"""What a job sent, as Artifacts shows it (backend/sent_details.py)."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from backend.byok import ledger  # noqa: E402
from backend.sent_details import sent_details  # noqa: E402


def _byok_model():
    """A ledger model with a mode that has a labelled setting."""
    for model in ledger.CATALOG:
        for offering in model.offerings:
            for spec in offering.modes:
                if spec.supported and spec.settings:
                    return model, offering.provider, spec
    raise AssertionError("the ledger has no model with settings")


def test_a_provider_job_reports_the_sent_prompt_settings_and_references():
    model, provider, spec = _byok_model()
    setting = spec.settings[0]
    job = {"provider": provider, "model": model.id, "mode": spec.mode, "request": {
        "params": {"prompt": "  Written by the Prompt Writer  ", "resolution": "1080p", "aspect_ratio": "16:9",
                   "duration": 10, "settings": {setting.key: "x"}},
        "references": [{"kind": "image", "url": "https://h/a.png", "local": "/outputs/a.png", "role": "reference"},
                       {"kind": "voice", "url": "https://h/b.mp3"}],
    }}
    sent = sent_details(job)
    assert sent["model"] == model.name
    assert sent["prompt"] == "Written by the Prompt Writer"
    assert sent["settings"] == [{"label": "Resolution", "value": "1080p"}, {"label": "Aspect ratio", "value": "16:9"},
                                {"label": "Duration", "value": "10 s"}, {"label": setting.label, "value": "x"}]
    assert sent["loras"] == []
    assert sent["references"] == [{"kind": "image", "local": "/outputs/a.png", "url": "https://h/a.png"},
                                  {"kind": "audio", "url": "https://h/b.mp3"}]


def test_settings_that_are_off_or_empty_are_left_out_and_unknown_keys_are_humanized():
    job = {"provider": "kie", "model": "no-such-model", "mode": "text_to_image", "request": {
        "params": {"prompt": "p", "resolution": "", "settings": {"enhance_prompt": False, "seed": 0, "camera_fixed": True}},
    }}
    sent = sent_details(job)
    assert sent["model"] == "no-such-model"
    assert sent["settings"] == [{"label": "Seed", "value": "0"}, {"label": "Camera fixed", "value": "On"}]
    assert sent["references"] == []


def test_a_remote_comfyui_job_reports_its_workflow_drawn_seed_loras_and_files():
    job = {"provider": "remote_comfyui", "model": "h3-i2v", "mode": "workflow", "request": {
        "workflow_title": "H3 Image to Video", "prompt": "A café at night",
        "inputs": {"prompt": "A café at night", "image": "/outputs/in.png"},
        "settings": {"aspect_ratio": "9:16 (Portrait)", "duration": 7, "seed": 42},
        "loras": [{"name": "summervibes.safetensors", "strength": 0.8}],
        "references": [{"kind": "image", "local": "/outputs/in.png"}],
    }}
    sent = sent_details(job)
    assert sent["model"] == "H3 Image to Video"
    assert sent["prompt"] == "A café at night"
    assert sent["settings"] == [{"label": "Aspect ratio", "value": "9:16 (Portrait)"},
                                {"label": "Duration", "value": "7"}, {"label": "Seed", "value": "42"}]
    assert sent["loras"] == [{"name": "summervibes.safetensors", "strength": 0.8}]
    assert sent["references"] == [{"kind": "image", "local": "/outputs/in.png"}]


def test_an_older_remote_comfyui_job_takes_its_prompt_from_the_text_input():
    job = {"provider": "remote_comfyui", "model": "wf", "request": {
        "inputs": {"image": "/outputs/in.png", "text": "old prompt"}, "settings": {}, "loras": []}}
    sent = sent_details(job)
    assert (sent["model"], sent["prompt"], sent["references"]) == ("wf", "old prompt", [])


def test_a_malformed_request_gives_an_empty_record_not_an_error():
    for request in (None, "x", {"params": "x", "references": "x"}, {"params": {"settings": [1]}}):
        sent = sent_details({"provider": "kie", "model": "m", "request": request})
        assert sent == {"model": "m", "prompt": "", "settings": [], "loras": [], "references": []}
