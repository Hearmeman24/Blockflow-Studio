"""The saved pod connection: one RunPod proxy origin, shared by every block.

One private app pref (``settings_store.PRIVATE_APP_PREFS``) holds the URL and
a random secret, as JSON: ``{"secret": "<64 hex>", "origin": "<url>" or null}``.
The secret is made once and kept when the URL is replaced or removed, so the
same pod keeps its names. Only this module reads or writes the pref.

The URL is checked when it is saved and again on every read. Any other stored
value is the ``invalid`` state: it is never used or returned, and saving over
it makes a new secret. Replies get
``public()``: the status, a masked label and the pod's key. ``repr`` shows neither the
URL nor the secret.
"""
from __future__ import annotations

import hmac
import json
import re
import secrets
from dataclasses import dataclass, field
from typing import Any

from backend import settings_store
from backend.remote_comfyui.states import ConnectionEvent, next_connection
from backend.statuses import RemoteConnectionStatus

URL_HELP = ("Paste the pod's address exactly as RunPod shows it: "
            "https://<pod id>-<port>.proxy.runpod.net, with nothing after it.")

# The pod id and port share one DNS label (63 characters). Only ASCII matches.
_ORIGIN = re.compile(r"https://([a-z0-9]{1,57})-([1-9][0-9]{0,4})\.proxy\.runpod\.net")
_SECRET = re.compile(r"[0-9a-f]{64}")
_PASTE_WHITESPACE = " \t\r\n"


class InvalidPodUrl(ValueError):
    """The message never contains the submitted value."""

    def __init__(self) -> None:
        super().__init__(URL_HELP)


@dataclass(frozen=True)
class Pod:
    origin: str = field(repr=False)
    pod_id: str = field(repr=False)
    port: int
    secret: bytes = field(repr=False)

    def _name(self, use: str) -> str:
        """Keyed, because the label shows enough of the address to guess the
        rest and check it against a plain hash. One ``use`` says nothing about
        another."""
        return hmac.digest(self.secret, f"blockflow remote-comfyui {use}\n{self.origin}".encode("ascii"),
                           "sha256").hex()

    @property
    def host(self) -> str:
        return self.origin.removeprefix("https://")

    @property
    def label(self) -> str:
        last4 = settings_store.mask_last4(self.pod_id)
        return f"RunPod …{last4}, port {self.port}" if last4 else f"RunPod, port {self.port}"

    @property
    def fingerprint(self) -> str:
        """Identifies the pod in a job record without storing its URL."""
        return self._name("fingerprint")

    @property
    def key(self) -> str:
        """Tells replies of one pod from another's. Changes exactly when the address does."""
        return self._name("key")[:32]


@dataclass(frozen=True)
class Connection:
    status: RemoteConnectionStatus
    pod: Pod | None  # set only while ``configured``


def parse_origin(value: str, secret: bytes) -> Pod:
    """The pod for an exact origin: no trailing slash, no whitespace."""
    match = _ORIGIN.fullmatch(value)
    if match is None or int(match[2]) > 65535:
        raise InvalidPodUrl()
    return Pod(origin=value, pod_id=match[1], port=int(match[2]), secret=secret)


def _new_secret() -> bytes:
    return secrets.token_bytes(32)


def _encode(secret: bytes, origin: str | None) -> str:
    return json.dumps({"secret": secret.hex(), "origin": origin})


def _decode(stored: str | None) -> tuple[Connection, bytes | None]:
    """The connection, and the secret when there is one to keep."""
    if stored is None:
        return Connection(RemoteConnectionStatus.NOT_CONFIGURED, None), None
    try:
        doc = json.loads(stored)
        if not isinstance(doc, dict) or set(doc) != {"secret", "origin"}:
            raise ValueError
        text, origin = doc["secret"], doc["origin"]
        if not isinstance(text, str) or not _SECRET.fullmatch(text) or not isinstance(origin, str | None):
            raise ValueError
        secret = bytes.fromhex(text)
        if origin is None:
            return Connection(RemoteConnectionStatus.NOT_CONFIGURED, None), secret
        return Connection(RemoteConnectionStatus.CONFIGURED, parse_origin(origin, secret)), secret
    except (ValueError, RecursionError):  # also InvalidPodUrl
        status = next_connection(RemoteConnectionStatus.CONFIGURED, ConnectionEvent.FOUND_INVALID)
        return Connection(status, None), None


def load() -> Connection:
    return _decode(settings_store.get_app_pref(settings_store.REMOTE_COMFYUI_CONNECTION_PREF))[0]


def _store(event: ConnectionEvent, origin: str | None) -> Connection:
    """The one write. Reading the secret and storing it is one step, so
    simultaneous writes never replace each other's secret."""
    def change(stored: str | None) -> str:
        found, secret = _decode(stored)
        next_connection(found.status, event)
        return _encode(secret or _new_secret(), origin)

    return _decode(settings_store.update_app_pref(settings_store.REMOTE_COMFYUI_CONNECTION_PREF, change))[0]


def save(raw: str) -> Pod:
    """Store what the user pasted. Raises ``InvalidPodUrl`` and keeps the saved one."""
    origin = raw.strip(_PASTE_WHITESPACE).removesuffix("/")
    parse_origin(origin, b"")  # only the check: its names are never used
    pod = _store(ConnectionEvent.SAVED, origin).pod
    if pod is None:
        raise InvalidPodUrl()
    return pod


def clear() -> None:
    _store(ConnectionEvent.CLEARED, None)


def public(connection: Connection) -> dict[str, Any]:
    """What a reply may say about the connection."""
    pod = connection.pod
    return {"status": connection.status.value, "configured": pod is not None,
            "label": pod.label if pod else None, "key": pod.key if pod else None}
