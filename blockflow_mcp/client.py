"""The one HTTP client every tool group uses, plus the shared result helpers.

The MCP server only talks to the local BlockFlow backend (``BLOCKFLOW_URL``,
default ``http://127.0.0.1:47301``). It never reads, holds or sends a provider
key: the backend owns them.

Tests replace the process-wide client with ``set_client(BackendClient(...,
transport=fake))``; nothing here needs FastMCP.
"""

import functools
import json
import os
import re
import socket
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping
from typing import Any

DEFAULT_URL = "http://127.0.0.1:47301"
URL_ENV = "BLOCKFLOW_URL"
DEFAULT_TIMEOUT_S = 60.0
USER_AGENT = "blockflow-mcp"
BUDGET_PATH = "/api/mcp/budget"
BUDGET_TIMEOUT_S = 3.0  # the tool has already run: never hold its result back for long

# (method, url, headers, body, timeout) -> (status, body bytes)
Transport = Callable[[str, str, dict[str, str], bytes | None, float], tuple[int, bytes]]


class BackendError(Exception):
    """A request the backend could not answer usefully (not running, bad reply).

    ``may_have_arrived`` is True when the request may have reached the backend
    before it failed (a timeout or a dropped connection, or an answer that was
    not JSON), so whatever it asked for may have happened; False when it
    certainly did not (connection refused, unknown host)."""

    def __init__(self, kind: str, message: str, status: int | None = None, *,
                 may_have_arrived: bool = False) -> None:
        super().__init__(message)
        self.kind, self.message, self.status = kind, message, status
        self.may_have_arrived = may_have_arrived


def _never_sent(exc: BaseException) -> bool:
    """True when ``exc`` proves the request never reached the backend."""
    reason = exc.reason if isinstance(exc, urllib.error.URLError) and not isinstance(
        exc, urllib.error.HTTPError) else exc
    return isinstance(reason, (ConnectionRefusedError, socket.gaierror, ValueError, str))


def urllib_transport(method: str, url: str, headers: dict[str, str], body: bytes | None,
                     timeout: float) -> tuple[int, bytes]:
    request = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as resp:  # noqa: S310 - local backend URL
            return resp.status, resp.read()
    except urllib.error.HTTPError as err:
        return err.code, err.read()


class BackendClient:
    def __init__(self, base_url: str | None = None, transport: Transport | None = None,
                 timeout: float = DEFAULT_TIMEOUT_S) -> None:
        self.base_url = (base_url or os.environ.get(URL_ENV) or DEFAULT_URL).rstrip("/")
        self.transport = transport or urllib_transport
        self.timeout = timeout

    def request(self, method: str, path: str, *, params: Mapping[str, Any] | None = None, json_body: Any = None,
                data: bytes | None = None, headers: Mapping[str, str] | None = None,
                timeout: float | None = None) -> tuple[int, Any]:
        """(status, parsed JSON body). Raises BackendError when the backend is
        unreachable or does not answer with JSON."""
        url = self.base_url + path
        if params:
            query = {k: v for k, v in params.items() if v is not None and v != ""}
            if query:
                url += "?" + urllib.parse.urlencode(query, doseq=True)
        sent_headers = {"Accept": "application/json", "User-Agent": USER_AGENT, **(headers or {})}
        body = data
        if json_body is not None:
            body = json.dumps(json_body).encode("utf-8")
            sent_headers["Content-Type"] = "application/json"
        try:
            status, raw = self.transport(method, url, sent_headers, body, timeout or self.timeout)
        except BackendError:
            raise
        except (OSError, ValueError) as exc:
            raise BackendError("backend_unreachable", unreachable_message(self.base_url, exc),
                               may_have_arrived=not _never_sent(exc)) from None
        try:
            parsed = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise BackendError("bad_response", f"BlockFlow answered {method} {path} with HTTP {status} and a body "
                                               "that is not JSON.", status, may_have_arrived=True) from None
        return status, parsed

    def get(self, path: str, **kw: Any) -> tuple[int, Any]:
        return self.request("GET", path, **kw)

    def post(self, path: str, **kw: Any) -> tuple[int, Any]:
        return self.request("POST", path, **kw)


def unreachable_message(base_url: str, exc: BaseException) -> str:
    # No "try again": this can follow a submit, and a second one could be a second paid job.
    return (f"BlockFlow Studio is not reachable at {base_url} ({type(exc).__name__}). It may be restarting, which "
            "usually takes less than a minute. If it stays unreachable, start the app with `uv run app.py` in the "
            f"repository folder, or set {URL_ENV} to where it runs.")


_client: BackendClient | None = None


def get_client() -> BackendClient:
    global _client
    if _client is None:
        _client = BackendClient()
    return _client


def set_client(client: BackendClient | None) -> None:
    """Replace the process-wide client (tests); None resets to the default."""
    global _client
    _client = client


# ------------------------------------------------------------------ results


def error(kind: str, message: str, **details: Any) -> dict[str, Any]:
    """A structured failure: ``{"ok": False, "error": {"kind", "message", ...}}``."""
    return {"ok": False, "error": {"kind": kind, "message": message, **details}}


class ToolFailure(Exception):
    """Raise inside a tool to return ``error(kind, message, **details)``."""

    def __init__(self, kind: str, message: str, **details: Any) -> None:
        super().__init__(message)
        self.result = error(kind, message, **details)


# Same rule as backend/job_store.py: a key whose last name segment is a secret word.
_SECRET_KEY_RE = re.compile(r"(^|_)(key|token|secret|authorization|password)$")


def _is_secret_name(name: str) -> bool:
    name = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1_\2", name))
    return bool(_SECRET_KEY_RE.search(re.sub(r"[-\s]", "_", name.lower())))


def scrub(value: Any) -> Any:
    """Deep copy without secret-named keys: no key ever reaches tool output.
    The bare name ``key`` is kept: it names a setting in the catalog."""
    if isinstance(value, Mapping):
        return {k: scrub(v) for k, v in value.items()
                if not (isinstance(k, str) and k != "key" and _is_secret_name(k))}
    if isinstance(value, (list, tuple)):
        return [scrub(v) for v in value]
    return value


def failure_result(exc: Exception) -> dict[str, Any]:
    """The structured result for an exception a tool raised (see ``tool``)."""
    if isinstance(exc, ToolFailure):
        return scrub(exc.result)
    if isinstance(exc, BackendError):
        return error(exc.kind, exc.message, **({"status": exc.status} if exc.status else {}))
    return error("internal", f"The MCP server hit an unexpected error: {type(exc).__name__}: {exc}")


# ------------------------------------------------------------------ mcp_budget

_PERIODS = {"hour", "day", "month"}
_AMOUNTS = ("limit_usd", "spent_usd", "remaining_usd")


def _valid_usage(usage: Any) -> bool:
    return (isinstance(usage, Mapping) and isinstance(usage.get("resets_at"), str)
            and all(isinstance(usage.get(k), (int, float)) and not isinstance(usage[k], bool) for k in _AMOUNTS))


def read_mcp_budget() -> Any:
    """The MCP budget as results report it: ``"not_set"``, ``{"hour" | "day" |
    "month": {limit_usd, spent_usd, remaining_usd, resets_at}}`` for the limits
    the user set, or ``"unavailable"`` when it cannot be read. Never raises."""
    try:
        status, body = get_client().get(BUDGET_PATH, timeout=BUDGET_TIMEOUT_S)
        budget = checked(status, body, "Reading the MCP budget").get("mcp_budget") if body.get("ok") is True else None
        if budget == "not_set" or (isinstance(budget, dict) and budget and set(budget) <= _PERIODS
                                   and all(_valid_usage(usage) for usage in budget.values())):
            return budget
    except Exception:  # noqa: BLE001 - it must never turn a result into a failure
        pass
    return "unavailable"


def add_mcp_budget(result: dict[str, Any]) -> dict[str, Any]:
    """A copy of a tool result with the current ``mcp_budget``. ``tool`` adds it
    to everything a tool returns; a launcher that answers without calling the
    tool passes its own result through here. Never raises."""
    return {**result, "mcp_budget": read_mcp_budget()}


def tool(*, read_only: bool, spends: bool = False) -> Callable[[Callable[..., dict[str, Any]]], Callable[..., dict[str, Any]]]:
    """Mark a tool function, turn failures into structured results, and add
    ``mcp_budget`` to every result, read after the tool has run.

    ``read_only`` / ``spends`` become the MCP tool annotations."""

    def decorate(fn: Callable[..., dict[str, Any]]) -> Callable[..., dict[str, Any]]:
        @functools.wraps(fn)
        def wrapper(*args: Any, **kwargs: Any) -> dict[str, Any]:
            try:
                result = scrub(fn(*args, **kwargs))
            except Exception as exc:  # noqa: BLE001 - a tool answers, it never dumps a traceback
                result = failure_result(exc)
            return add_mcp_budget(result)

        wrapper.mcp_annotations = {  # type: ignore[attr-defined]
            "readOnlyHint": read_only,
            "destructiveHint": False,
            "idempotentHint": read_only,
            "openWorldHint": spends,
        }
        return wrapper

    return decorate


def backend_failure(status: int, body: Any, what: str) -> ToolFailure:
    """A ToolFailure from a backend error reply ({ok: false, error, kind, issues, budget?,
    job_ids?} or FastAPI {detail})."""
    body = body if isinstance(body, Mapping) else {}
    message = body.get("error") or body.get("message") or body.get("detail") or f"{what} failed (HTTP {status})."
    if not isinstance(message, str):
        message = json.dumps(message)
    details: dict[str, Any] = {"status": status}
    # budget: which MCP budget limits refused it; job_ids: the jobs a used batch_id has
    for name in ("issues", "budget", "job_ids"):
        if body.get(name):
            details[name] = body[name]
    kind = body.get("kind") if isinstance(body.get("kind"), str) else ("not_found" if status == 404 else "backend")
    return ToolFailure(kind, message, **details)


def checked(status: int, body: Any, what: str) -> dict[str, Any]:
    """The body of a successful backend reply, else raise its ToolFailure."""
    if status >= 400 or not isinstance(body, Mapping) or body.get("ok") is False:
        raise backend_failure(status, body, what)
    return dict(body)
