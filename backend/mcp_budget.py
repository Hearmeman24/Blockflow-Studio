"""The MCP budget: how much jobs started through the MCP server may spend per
calendar hour, day and month (Settings, then Costs).

- The limits are one app pref, ``mcp_budget``: ``{"hour", "day", "month"}`` in
  US dollars, null for no limit. A missing pref means no limits ("not set"),
  the default, which blocks nothing.
- Windows follow the calendar in the server's local time zone (``window``).
- Spending is read from the stored MCP jobs (``source: "mcp"``) by
  ``created_at``; pipeline jobs are neither counted nor limited. Nothing else
  is stored, so it is the same after a restart. ``counted_usd`` says what one
  job counts.
- ``check`` is called by ``backend.byok.service`` under its submit lock, right
  before the job rows are created. A created job counts its estimate at once,
  which makes it the reservation.

It fails closed: limits or spending that cannot be read raise ``BudgetError``
("budget_unavailable"); they never read as "not set" or as zero.
"""

from __future__ import annotations

import json
import logging
import math
import time
from collections.abc import Callable, Collection, Mapping, Sequence
from datetime import datetime, timedelta, tzinfo
from decimal import Decimal
from enum import StrEnum
from typing import Any

from backend import job_store, settings_store
from backend.statuses import JobStatus

logger = logging.getLogger(__name__)

PREF = "mcp_budget"
SOURCE = "mcp"
NOT_SET = "not_set"
UNAVAILABLE = "unavailable"
ESTIMATE_FIELD = "estimate_usd"  # in an MCP job's request: the backend's own estimate, or null

# Injection points (tests replace these). None is the server's local time zone.
clock: Callable[[], float] = time.time
time_zone: tzinfo | None = None


class Period(StrEnum):
    HOUR = "hour"
    DAY = "day"
    MONTH = "month"


Limits = dict[str, float | None]


class InvalidLimits(ValueError):
    """Limits that cannot be used. The message never contains the value."""


class BudgetError(Exception):
    """An MCP submit the budget blocks, or a budget that cannot be read.

    ``kind``: ``budget_exceeded`` | ``budget_unknown_cost`` (the request has no
    estimate in US dollars) | ``budget_unavailable``. ``details`` is the
    ``budget`` object of the error reply."""

    def __init__(self, kind: str, message: str, details: Mapping[str, Any] | None = None) -> None:
        super().__init__(message)
        self.kind, self.message, self.details = kind, message, dict(details or {})


# ------------------------------------------------------------------ limits


def _dollars(value: Any) -> float | None:
    """``value`` as a finite number of dollars, 0 or more; None for anything else."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        number = float(value)
    except OverflowError:
        return None
    return number if math.isfinite(number) and number >= 0 else None


def parse_limits(value: Any) -> Limits:
    """Checked limits from ``{"hour", "day", "month"}``, each a number or null.
    All three are required, so a partial update cannot drop a limit by accident."""
    if not isinstance(value, Mapping) or set(value) != set(Period):
        raise InvalidLimits("Send hour, day and month, each a number of US dollars, or null for no limit.")
    limits: Limits = {}
    for period in Period:
        limit = None if value[period] is None else _dollars(value[period])
        if limit is None and value[period] is not None:
            raise InvalidLimits(f"The {period} limit must be a number of US dollars, 0 or more, or null for no limit.")
        limits[period.value] = limit
    return limits


def parse_pref(text: str) -> Limits:
    """The limits in the stored preference text. Raises ``InvalidLimits``."""
    try:
        value = json.loads(text)
    except (TypeError, ValueError):
        raise InvalidLimits("The limits must be JSON.") from None
    return parse_limits(value)


def read_limits() -> Limits:
    """The saved limits (all null when none were saved)."""
    try:
        text = settings_store.get_app_pref(PREF)
        return dict.fromkeys((p.value for p in Period), None) if text is None else parse_pref(text)
    except Exception as exc:  # noqa: BLE001 - fail closed, whatever went wrong
        logger.warning("could not read the MCP budget setting (%s)", type(exc).__name__)
        raise BudgetError("budget_unavailable", "The MCP budget setting could not be read, so MCP generations are "
                                                "blocked. Save the MCP budget again in Settings → Costs.") from None


def save_limits(value: Any) -> Limits:
    """Check and store all the limits in one write."""
    limits = parse_limits(value)
    try:
        settings_store.set_app_pref(PREF, json.dumps(limits))
    except Exception as exc:  # noqa: BLE001
        logger.warning("could not save the MCP budget setting (%s)", type(exc).__name__)
        raise BudgetError("budget_unavailable", "The MCP budget could not be saved. Try again.") from None
    return limits


# ------------------------------------------------------------------ calendar windows


def _local(now: float, zone: tzinfo | None) -> datetime:
    """``now`` in ``zone`` (None: the server's), with its UTC offset."""
    return datetime.fromtimestamp(now).astimezone() if zone is None else datetime.fromtimestamp(now, zone)


def _instant(wall: datetime, zone: tzinfo | None, fold: int = 0) -> float:
    """When the wall-clock time ``wall`` happens. With fold 0, a time skipped by
    a clock change is the moment of the change, and a repeated one is its first
    occurrence; fold 1 gives the second occurrence."""
    return wall.replace(tzinfo=zone, fold=fold).timestamp()


def window(period: str, now: float, zone: tzinfo | None = None) -> tuple[float, float]:
    """(start, end) of the calendar ``period`` that contains ``now``, as
    timestamps. Found on the wall clock, never by adding seconds, so days of 23
    or 25 hours are right. When a clock change repeats an hour, each of the two
    is its own window."""
    # Not _local: for the server's own zone its fixed offset loses the fold.
    here = datetime.fromtimestamp(now) if zone is None else datetime.fromtimestamp(now, zone)
    fold, here = here.fold, here.replace(tzinfo=None, fold=0)
    top = here.replace(minute=0, second=0, microsecond=0)
    match Period(period):
        case Period.HOUR:
            repeat = _instant(top, zone, 1)
            if repeat > now:  # the first of two: it ends where the second begins
                return _instant(top, zone), repeat
            # Fold 1 only means something for a repeated time, not for a skipped one.
            start = repeat if fold else _instant(top, zone)
            return start, _instant(top + timedelta(hours=1), zone)
        case Period.DAY:
            first = top.replace(hour=0)
            return _instant(first, zone), _instant(first + timedelta(days=1), zone)
        case Period.MONTH:
            first = top.replace(day=1, hour=0)
            return _instant(first, zone), _instant((first + timedelta(days=32)).replace(day=1), zone)


# ------------------------------------------------------------------ what a job counts


def usd_value(amount: Any) -> float | None:
    """US dollars of an estimate or a charge ``{amount, unit, usd_equivalent}``,
    or None when they are not known. The same reading as
    ``blockflow_mcp.tools_generation.estimate_usd``."""
    if not isinstance(amount, Mapping):
        return None
    usd = amount.get("usd_equivalent")
    if usd is None and str(amount.get("unit", "")).lower() == "usd":
        usd = amount.get("amount")
    return _dollars(usd)


def _money(usd: float) -> Decimal:
    """Exact sums and comparisons (0.1 + 0.2 fits a limit of 0.3), without the
    noise float prices carry."""
    return Decimal(repr(round(usd, 9)))


def _always(job: Mapping[str, Any]) -> bool:
    return True


def _may_have_been_sent(job: Mapping[str, Any]) -> bool:
    """False only when the stored job proves nothing was sent. The generation
    service stores ``provider_request`` before it calls the provider, and stops
    if the job has ended by then, so an ended job without one was never sent."""
    request = job.get("request") or {}
    return "provider_request" in request or bool(job.get("remote_job_id")) or job.get("cost") is not None


# Whether a job without a known actual cost counts its estimate. An active job
# always does: that is its reservation.
ESTIMATE_COUNTS: Mapping[JobStatus, Callable[[Mapping[str, Any]], bool]] = {
    JobStatus.QUEUED: _always,
    JobStatus.RUNNING: _always,
    JobStatus.COMPLETED: _always,
    JobStatus.FAILED: _may_have_been_sent,
    JobStatus.CANCELLED: _may_have_been_sent,
    JobStatus.TIMED_OUT: _may_have_been_sent,
}
if set(ESTIMATE_COUNTS) != set(JobStatus):  # a new job status must decide what it counts
    raise RuntimeError("ESTIMATE_COUNTS must have exactly one entry per JobStatus")


def counted_usd(job: Mapping[str, Any]) -> Decimal:
    """What ``job`` counts towards the budget: its actual cost when known, else
    its saved estimate if the provider may charge for it, else 0. A job from
    before estimates were saved counts only its actual cost. Raises ValueError
    for a job that cannot be read."""
    actual = usd_value(job.get("cost"))
    if actual is not None:
        return _money(actual)
    estimate = (job.get("request") or {}).get(ESTIMATE_FIELD)
    if not ESTIMATE_COUNTS[JobStatus(job.get("status"))](job) or estimate is None:
        return Decimal(0)
    usd = _dollars(estimate)
    if usd is None:
        raise ValueError("the job's saved estimate is not a number of dollars")
    return _money(usd)


# ------------------------------------------------------------------ status and check


def _usage(limits: Limits) -> dict[str, dict[str, Any]]:
    """Per limited period: limit, spending, what remains and when it resets."""
    now, zone = clock(), time_zone
    windows = {p: window(p, now, zone) for p, limit in limits.items() if limit is not None}
    if not windows:
        return {}
    totals = dict.fromkeys(windows, Decimal(0))
    try:
        oldest = min(start for start, _ in windows.values())
        for job in job_store.get_store().iter_jobs(source=SOURCE, created_from=oldest):
            counted = counted_usd(job)
            for period, (start, _) in windows.items():
                if job["created_at"] >= start:
                    totals[period] += counted
    except Exception as exc:  # noqa: BLE001 - fail closed, whatever went wrong
        logger.warning("could not read the MCP spending (%s)", type(exc).__name__)
        raise BudgetError("budget_unavailable", "What MCP jobs have spent could not be read, so MCP generations "
                                                "are blocked while a limit is set.") from None
    usage: dict[str, dict[str, Any]] = {}
    for period, (_, end) in windows.items():
        limit = limits[period]
        assert limit is not None
        usage[period] = {"limit_usd": limit, "spent_usd": float(totals[period]),
                         "remaining_usd": float(max(Decimal(0), _money(limit) - totals[period])),
                         "resets_at": _local(end, zone).isoformat()}
    return usage


def status(limits: Limits | None = None) -> str | dict[str, dict[str, Any]]:
    """``mcp_budget`` as tool results report it: ``"not_set"``, or the usage
    per limited period. Raises ``BudgetError`` when it cannot be read."""
    return _usage(read_limits() if limits is None else limits) or NOT_SET


def check(costs: Sequence[float | None], names: Sequence[str] = (), unmeasured: Collection[int] = ()) -> None:
    """Raise ``BudgetError`` unless jobs with these estimates, together, fit
    every limit. Call it under the submit lock, right before creating them.
    ``names`` says what each cost is for (the items of a batch).
    ``unmeasured``: the indexes of costs that are unknown because a reference
    video's length could not be measured."""
    usage = _usage(read_limits())
    if not usage:
        return
    unknown = [i for i, cost in enumerate(costs) if cost is None]
    if unknown:
        def what(indexes: list[int]) -> str:
            return ", ".join(names[i] for i in indexes) if names else "this request"

        reasons = []
        other = [i for i in unknown if i not in unmeasured]
        video = [i for i in unknown if i in unmeasured]
        if other:
            reasons.append(f"there is no cost estimate in US dollars for {what(other)}")
        if video:
            reasons.append(f"the length of a reference video in {what(video)} could not be measured, and the cost "
                           "depends on it (only local video files can be measured, and that needs ffprobe)")
        raise BudgetError("budget_unknown_cost", f"Not submitted: an MCP budget is set, and {'; '.join(reasons)}. "
                                                 "allow_unknown_cost does not override the budget.")
    total = sum((_money(cost) for cost in costs if cost is not None), Decimal(0))
    # A limit of 0 blocks free generations too.
    exceeded = [{"period": period, **use} for period, use in usage.items()
                if use["limit_usd"] == 0 or total > _money(use["remaining_usd"])]
    if exceeded:
        parts = [f"the {e['period']} limit of {_text(e['limit_usd'])} has {_text(e['remaining_usd'])} left and "
                 f"resets at {e['resets_at']}" for e in exceeded]
        raise BudgetError("budget_exceeded", f"Not submitted: the estimated cost is {_text(float(total))}, but "
                                             f"{'; '.join(parts)}.",
                          {"requested_usd": float(total), "exceeded": exceeded})


def _text(usd: float) -> str:
    return f"${_money(usd):f}"
