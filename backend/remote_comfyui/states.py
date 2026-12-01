"""The connection, readiness and run lifecycles. The states of the first two
are declared in ``backend/statuses.py`` (they cross the API); a run's states
are kept in memory only. The events and the transitions are declared here. A
pair that is not listed is refused."""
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


class RunState(StrEnum):
    """What the worker of one job is doing. Never stored: after a restart a
    job starts in ``following`` if ComfyUI had accepted it, else in
    ``confirming``."""

    PREPARING = "preparing"      # uploading; nothing has been queued
    SUBMITTING = "submitting"    # the one POST /prompt is in flight
    CONFIRMING = "confirming"    # its reply was lost: looking the id up
    FOLLOWING = "following"      # ComfyUI has the job
    DOWNLOADING = "downloading"  # it finished; saving the output
    EXPIRING = "expiring"        # over the time limit: stopping it on the pod
    CANCELLING = "cancelling"    # cancelled by the user: stopping it on the pod
    COMPLETED = "completed"
    FAILED = "failed"
    TIMED_OUT = "timed_out"
    CANCELLED = "cancelled"


class RunEvent(StrEnum):
    SEND = "send"
    ACCEPT = "accept"          # ComfyUI has our id
    LOSE_REPLY = "lose_reply"  # it may or may not have it
    FINISH = "finish"
    SAVE = "save"
    FAIL = "fail"
    EXPIRE = "expire"
    CANCEL = "cancel"
    STOP_ENDED = "stop_ended"  # the attempt to stop it on the pod ended, confirmed or not


# Nothing leads back to ``submitting``: a job is sent at most once.
RUN_TRANSITIONS: Mapping[RunState, Mapping[RunEvent, RunState]] = {
    RunState.PREPARING: {
        RunEvent.SEND: RunState.SUBMITTING,
        RunEvent.FAIL: RunState.FAILED,
        RunEvent.CANCEL: RunState.CANCELLED,
    },
    RunState.SUBMITTING: {
        RunEvent.ACCEPT: RunState.FOLLOWING,
        RunEvent.LOSE_REPLY: RunState.CONFIRMING,
        RunEvent.FAIL: RunState.FAILED,
        RunEvent.CANCEL: RunState.CANCELLING,
    },
    RunState.CONFIRMING: {
        RunEvent.ACCEPT: RunState.FOLLOWING,
        RunEvent.FAIL: RunState.FAILED,
        RunEvent.EXPIRE: RunState.EXPIRING,
        RunEvent.CANCEL: RunState.CANCELLING,
    },
    RunState.FOLLOWING: {
        RunEvent.FINISH: RunState.DOWNLOADING,
        RunEvent.FAIL: RunState.FAILED,
        RunEvent.EXPIRE: RunState.EXPIRING,
        RunEvent.CANCEL: RunState.CANCELLING,
    },
    RunState.DOWNLOADING: {
        RunEvent.SAVE: RunState.COMPLETED,
        RunEvent.FAIL: RunState.FAILED,
        RunEvent.CANCEL: RunState.CANCELLED,
    },
    RunState.EXPIRING: {
        RunEvent.FINISH: RunState.DOWNLOADING,  # it finished before it could be stopped
        RunEvent.STOP_ENDED: RunState.TIMED_OUT,
        RunEvent.FAIL: RunState.FAILED,
        RunEvent.CANCEL: RunState.CANCELLING,
    },
    RunState.CANCELLING: {RunEvent.STOP_ENDED: RunState.CANCELLED},
    RunState.COMPLETED: {},
    RunState.FAILED: {},
    RunState.TIMED_OUT: {},
    RunState.CANCELLED: {},
}


def next_run(state: RunState, event: RunEvent) -> RunState:
    try:
        return RUN_TRANSITIONS[state][event]
    except KeyError:
        raise InvalidTransition(f"{event} is not allowed while {state}") from None
