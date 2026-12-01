"""A Kie HTTP transport for the MCP budget and batch tests (no network, no
charge), and the environment they run in (a temporary database)."""

from __future__ import annotations

import json
import subprocess
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from backend import db, job_store, mcp_budget, settings_store
from backend.byok import service
from backend.byok.http import HttpResponse, RetryPolicy
from backend.byok.providers import get_adapter

KIE_KEY = "kie-BUDGET-SECRET-0123456789"
IMAGE_USD = 0.035  # seedream-5-pro at its defaults, in the bundled price list
WAIT = 10.0
UPLOADED_URL = "https://uploads.test/reference.mp4"


class KieTransport:
    """Accepts every createTask. A poll waits for ``gate``, then answers ``record``."""

    def __init__(self) -> None:
        self.creates: list[dict[str, Any]] = []
        self.create_error: BaseException | None = None
        self.record: dict[str, Any] = {"state": "fail", "failMsg": "no result", "failCode": "500"}
        self.gate = threading.Event()
        self._lock = threading.Lock()

    def __call__(self, method: str, url: str, headers: Any, body: bytes | None, timeout: float) -> HttpResponse:
        if url.endswith("/file-stream-upload"):
            return self._json({"code": 200, "data": {"downloadUrl": UPLOADED_URL}})
        if not url.endswith("/createTask"):
            self.gate.wait(WAIT)
            return self._json({"code": 200, "data": self.record})
        with self._lock:
            self.creates.append(json.loads(body or b"{}"))
            task = f"task_{len(self.creates)}"
        if self.create_error is not None:
            raise self.create_error
        return self._json({"code": 200, "msg": "success", "data": {"taskId": task}})

    @staticmethod
    def _json(value: Any) -> HttpResponse:
        return HttpResponse(200, json.dumps(value).encode())


@contextmanager
def budget_env(tmp_path: Path, monkeypatch: Any) -> Iterator[KieTransport]:
    path = tmp_path / "run_history.db"
    monkeypatch.setattr(db, "DB_PATH", path)
    monkeypatch.setattr(settings_store, "DB_PATH", path)
    settings_store.init_db()
    settings_store.set_credential("kie_api_key", KIE_KEY)
    for name in ("POLL_INITIAL_S", "POLL_MAX_S", "CANCEL_CHECK_S"):
        monkeypatch.setattr(service, name, 0)
    transport = KieTransport()
    retry = RetryPolicy(max_attempts=1, base_delay_s=0, sleep=lambda s: None)
    monkeypatch.setattr(service, "adapter_factory", lambda p, **kw: get_adapter(p, transport=transport, retry=retry))
    try:
        yield transport
    finally:
        transport.gate.set()
        service.shutdown()


def image_payload(**overrides: Any) -> dict[str, Any]:
    return {"provider": "kie", "model": "seedream-5-pro", "mode": "text_to_image",
            "params": {"prompt": "a lighthouse"}, "source": "mcp", **overrides}


class FakeFfprobe:
    """Stands in for ``subprocess.run``. Answers with ``outcomes[file name]``, or
    ``default``: the text ffprobe prints, an exit code, or an exception."""

    def __init__(self, default: Any = "10.0\n") -> None:
        self.default = default
        self.outcomes: dict[str, Any] = {}
        self.calls: list[tuple[list[str], dict[str, Any]]] = []

    def __call__(self, command: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        assert isinstance(command, list) and command[0] == "ffprobe" and not kwargs.get("shell")
        assert not service._submit_lock.locked(), "measured while holding the submit lock"
        self.calls.append((command, kwargs))
        outcome = self.outcomes.get(Path(command[-1]).name, self.default)
        if isinstance(outcome, BaseException):
            raise outcome
        code = outcome if isinstance(outcome, int) else 0
        return subprocess.CompletedProcess(command, code, outcome if isinstance(outcome, str) else "10.0\n", "")

    def files(self) -> list[str]:
        return [Path(command[-1]).name for command, _ in self.calls]


def set_limits(hour: float | None = None, day: float | None = None, month: float | None = None) -> None:
    mcp_budget.save_limits({"hour": hour, "day": day, "month": month})


def all_jobs() -> list[dict[str, Any]]:
    return list(job_store.get_store().iter_jobs())
