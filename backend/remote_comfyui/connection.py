"""The saved pod connection: one RunPod proxy origin, shared by every block.

The URL is a private app pref (``settings_store.PRIVATE_APP_PREFS``). It is
checked when it is saved and again on every read; a stored value that fails
the check is the ``invalid`` state and is never used or returned. Replies get
``public()``: the status, a masked label and the pod's key. ``repr`` never shows the URL.
"""
from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from typing import Any

from backend import settings_store
from backend.remote_comfyui.states import ConnectionEvent, next_connection
from backend.statuses import RemoteConnectionStatus

URL_HELP = ("Paste the pod's address exactly as RunPod shows it: "
            "https://<pod id>-<port>.proxy.runpod.net, with nothing after it.")

# The pod id and port share one DNS label (63 characters). Only ASCII matches.
_ORIGIN = re.compile(r"https://([a-z0-9]{1,57})-([1-9][0-9]{0,4})\.proxy\.runpod\.net")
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
        return hashlib.sha256(self.origin.encode("ascii")).hexdigest()

    @property
    def key(self) -> str:
        """Tells replies of one pod from another's. Changes exactly when the address does."""
        return self.fingerprint[:32]


@dataclass(frozen=True)
class Connection:
    status: RemoteConnectionStatus
    pod: Pod | None  # set only while ``configured``


def parse_origin(value: str) -> Pod:
    """The pod for an exact origin: no trailing slash, no whitespace."""
    match = _ORIGIN.fullmatch(value)
    if match is None or int(match[2]) > 65535:
        raise InvalidPodUrl()
    return Pod(origin=value, pod_id=match[1], port=int(match[2]))


def load() -> Connection:
    stored = settings_store.get_app_pref(settings_store.REMOTE_COMFYUI_CONNECTION_PREF)
    if not stored:
        return Connection(RemoteConnectionStatus.NOT_CONFIGURED, None)
    try:
        return Connection(RemoteConnectionStatus.CONFIGURED, parse_origin(stored))
    except InvalidPodUrl:
        return Connection(next_connection(RemoteConnectionStatus.CONFIGURED, ConnectionEvent.FOUND_INVALID), None)


def save(raw: str) -> Pod:
    """Store what the user pasted. Raises ``InvalidPodUrl`` and keeps the saved one."""
    pod = parse_origin(raw.strip(_PASTE_WHITESPACE).removesuffix("/"))
    next_connection(load().status, ConnectionEvent.SAVED)
    settings_store.set_app_pref(settings_store.REMOTE_COMFYUI_CONNECTION_PREF, pod.origin)
    return pod


def clear() -> None:
    next_connection(load().status, ConnectionEvent.CLEARED)
    settings_store.set_app_pref(settings_store.REMOTE_COMFYUI_CONNECTION_PREF, "")


def public(connection: Connection) -> dict[str, Any]:
    """What a reply may say about the connection."""
    pod = connection.pod
    return {"status": connection.status.value, "configured": pod is not None,
            "label": pod.label if pod else None, "key": pod.key if pod else None}
