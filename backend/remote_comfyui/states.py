"""The connection and readiness lifecycles. The states are declared in
``backend/statuses.py`` (they cross the API); the events and the transitions
are declared here. A pair that is not listed is refused."""
from __future__ import annotations

from collections.abc import Mapping
from enum import StrEnum

from backend.statuses import RemoteConnectionStatus as Connection
from backend.statuses import RemoteReadinessStatus as Readiness


class InvalidTransition(ValueError):
    """The event is not allowed in this state."""


class ConnectionEvent(StrEnum):
    SAVED = "saved"                  # a valid URL was stored
    CLEARED = "cleared"              # the user removed the connection
    FOUND_INVALID = "found_invalid"  # the stored value failed the URL check


CONNECTION_TRANSITIONS: Mapping[Connection, Mapping[ConnectionEvent, Connection]] = {
    Connection.NOT_CONFIGURED: {
        ConnectionEvent.SAVED: Connection.CONFIGURED,
        ConnectionEvent.CLEARED: Connection.NOT_CONFIGURED,
    },
    Connection.CONFIGURED: {
        ConnectionEvent.SAVED: Connection.CONFIGURED,
        ConnectionEvent.CLEARED: Connection.NOT_CONFIGURED,
        ConnectionEvent.FOUND_INVALID: Connection.INVALID,
    },
    Connection.INVALID: {
        ConnectionEvent.SAVED: Connection.CONFIGURED,
        ConnectionEvent.CLEARED: Connection.NOT_CONFIGURED,
        ConnectionEvent.FOUND_INVALID: Connection.INVALID,
    },
}


def next_connection(state: Connection, event: ConnectionEvent) -> Connection:
    try:
        return CONNECTION_TRANSITIONS[state][event]
    except KeyError:
        raise InvalidTransition(f"{event} is not allowed while {state}") from None


class ReadinessEvent(StrEnum):
    STARTED = "started"
    PASSED = "passed"
    FOUND_MISSING = "found_missing"
    CONNECTION_FAILED = "connection_failed"
    WORKFLOW_NOT_FOUND = "workflow_not_found"


# A check can start again from any state; only a running check can end.
READINESS_TRANSITIONS: Mapping[Readiness, Mapping[ReadinessEvent, Readiness]] = {
    Readiness.CHECKING: {
        ReadinessEvent.STARTED: Readiness.CHECKING,
        ReadinessEvent.PASSED: Readiness.READY,
        ReadinessEvent.FOUND_MISSING: Readiness.MISSING,
        ReadinessEvent.CONNECTION_FAILED: Readiness.CANNOT_CONNECT,
        ReadinessEvent.WORKFLOW_NOT_FOUND: Readiness.UNAVAILABLE,
    },
    Readiness.READY: {ReadinessEvent.STARTED: Readiness.CHECKING},
    Readiness.MISSING: {ReadinessEvent.STARTED: Readiness.CHECKING},
    Readiness.CANNOT_CONNECT: {ReadinessEvent.STARTED: Readiness.CHECKING},
    Readiness.UNAVAILABLE: {ReadinessEvent.STARTED: Readiness.CHECKING},
}


def next_readiness(state: Readiness, event: ReadinessEvent) -> Readiness:
    try:
        return READINESS_TRANSITIONS[state][event]
    except KeyError:
        raise InvalidTransition(f"{event} is not allowed while {state}") from None
