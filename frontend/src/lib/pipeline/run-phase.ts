/**
 * The run lifecycle of one pipeline tab, as one declared phase.
 *
 * The provider holds a single `RunPhase` and changes it only through
 * `transitionRun`. Everything else is derived from it: `isRunning` and
 * `runningBlockId` for the blocks, the persisted runtime, and the tab bar's
 * run state (`tabRunOf`), so the tab bar and the blocks cannot disagree.
 *
 * Every run carries a `runId`. Events from a run name it, and an event from a
 * run that is no longer the current one changes nothing: a cancelled run that
 * unwinds late cannot end, unlock or relabel the run that replaced it.
 *
 *   phase \ event   start      blockStarted(id)  cancel        finished(id)        resumeSettled
 *   idle(o)         running    -                 -             -                   -
 *   checking(r, o)  -          -                 idle(o)       -                   -
 *   running(r)      -          running (id==r)   cancelling(r) idle(outcome) id==r -
 *   cancelling(r)   running    -                 -             idle(cancelled) id==r -
 *   resuming        -          -                 idle(cancelled) -                 idle(resumed)
 *
 * A start with preflights (`run-preflight.ts`) goes to `checking` instead of
 * `running`; `o` is how the last run ended (`cancelled` from `cancelling`).
 * Only `checking(r, o)` takes the two events that end a check: `passed(r)` goes
 * to `running(r)`, `refused(r)` to `idle(o)`. Nothing has started while it
 * checks, so the saved runtime is not running and a reload comes back idle.
 * The tab bar shows it as running, so Stop is offered.
 *
 * `resuming` is the phase after a page reload that found jobs still in flight
 * for this tab's blocks: the tab shows as running until the last resumed poll
 * ends, and Stop cancels them.
 */

/** What the tab bar shows for a tab: kept as the three values it has always had. */
export type TabRunState = 'idle' | 'running' | 'done'

/** How the last run of a tab ended; `resumed` is a resume after a reload that ran to its end. */
export type RunOutcome = 'completed' | 'failed' | 'cancelled' | 'resumed'

export type RunPhase =
  | { kind: 'idle'; lastOutcome: RunOutcome | null }
  | { kind: 'checking'; runId: number; controller: AbortController; lastOutcome: RunOutcome | null }
  | { kind: 'running'; runId: number; controller: AbortController; blockId: string | null }
  /** A stop was asked for: the run drains its in-flight blocks, then saves. */
  | { kind: 'stopping'; runId: number }
  | { kind: 'cancelling'; runId: number }
  | { kind: 'resuming'; blockIds: readonly string[]; blockId: string | null }

export type RunEvent =
  | { type: 'start'; runId: number; controller: AbortController; withPreflights?: boolean }
  | { type: 'passed'; runId: number }
  | { type: 'refused'; runId: number }
  | { type: 'blockStarted'; runId: number; blockId: string }
  /** Stop gracefully: drain what runs, then save the run. */
  | { type: 'stop' }
  | { type: 'cancel' }
  | { type: 'finished'; runId: number; outcome: 'completed' | 'failed' }
  | { type: 'resumeSettled' }

export const IDLE_PHASE: RunPhase = { kind: 'idle', lastOutcome: null }

function unreachable(value: never): never {
  throw new Error(`Unknown run phase or event: ${JSON.stringify(value)}`)
}

/** The next phase; returns `phase` itself when the event does not apply. */
export function transitionRun(phase: RunPhase, event: RunEvent): RunPhase {
  switch (event.type) {
    case 'start':
      if (!canStartRun(phase)) return phase
      if (event.withPreflights) {
        const lastOutcome = phase.kind === 'idle' ? phase.lastOutcome : 'cancelled'
        return { kind: 'checking', runId: event.runId, controller: event.controller, lastOutcome }
      }
      return { kind: 'running', runId: event.runId, controller: event.controller, blockId: null }
    case 'passed':
      return phase.kind === 'checking' && phase.runId === event.runId
        ? { kind: 'running', runId: phase.runId, controller: phase.controller, blockId: null }
        : phase
    case 'refused':
      return phase.kind === 'checking' && phase.runId === event.runId
        ? { kind: 'idle', lastOutcome: phase.lastOutcome }
        : phase
    case 'blockStarted':
      return phase.kind === 'running' && phase.runId === event.runId && phase.blockId !== event.blockId
        ? { ...phase, blockId: event.blockId }
        : phase
    case 'stop':
      switch (phase.kind) {
        case 'checking': return { kind: 'idle', lastOutcome: phase.lastOutcome }
        case 'running': return { kind: 'stopping', runId: phase.runId }
        case 'resuming': return { kind: 'idle', lastOutcome: 'cancelled' }
        case 'idle':
        case 'stopping':
        case 'cancelling': return phase
        default: return unreachable(phase)
      }
    case 'cancel':
      switch (phase.kind) {
        case 'checking': return { kind: 'idle', lastOutcome: phase.lastOutcome }
        case 'running': return { kind: 'cancelling', runId: phase.runId }
        case 'stopping': return { kind: 'cancelling', runId: phase.runId }
        case 'resuming': return { kind: 'idle', lastOutcome: 'cancelled' }
        case 'idle':
        case 'cancelling': return phase
        default: return unreachable(phase)
      }
    case 'finished':
      if (!isCurrentRun(phase, event.runId)) return phase
      return { kind: 'idle', lastOutcome: phase.kind === 'cancelling' || phase.kind === 'stopping' ? 'cancelled' : event.outcome }
    case 'resumeSettled':
      return phase.kind === 'resuming' ? { kind: 'idle', lastOutcome: 'resumed' } : phase
    default:
      return unreachable(event)
  }
}

/** A run may start when nothing runs, or while a cancelled or stopping run is still unwinding. */
export function canStartRun(phase: RunPhase): boolean {
  return phase.kind === 'idle' || phase.kind === 'cancelling' || phase.kind === 'stopping'
}

/** Whether `runId` is the run this phase belongs to (running, cancelled and unwinding, or stopping and draining). */
export function isCurrentRun(phase: RunPhase, runId: number): boolean {
  return (phase.kind === 'running' || phase.kind === 'cancelling' || phase.kind === 'stopping') && phase.runId === runId
}

/** The runtime fields persisted per tab (`pipeline_runtime_v2_<tab>`) and read by the blocks. */
export function runtimeOf(phase: RunPhase): { isRunning: boolean; runningBlockId: string | null } {
  switch (phase.kind) {
    case 'running':
    case 'resuming':
      return { isRunning: true, runningBlockId: phase.blockId }
    case 'idle':
    case 'checking':
    case 'cancelling':
    case 'stopping':
      return { isRunning: false, runningBlockId: null }
    default:
      return unreachable(phase)
  }
}

export interface PublishedTabRun {
  state: TabRunState
  /** How the last run ended, or `cancelled` while a cancelled run unwinds. */
  outcome: RunOutcome | null
  /** Set while the preflights run: the tab shows as running, but no run has started. */
  checking?: true
  /** Set while a graceful stop drains: the loop keeps going, the run is saved. */
  stopped?: true
}

/**
 * What the tab bar shows. A cancelled or stopping run that is still unwinding
 * shows as idle (Run is offered again at once, as before); once it has unwound
 * it is `done`, like a finished or failed run, with Continue offered.
 */
export function tabRunOf(phase: RunPhase): PublishedTabRun {
  switch (phase.kind) {
    case 'idle': return { state: phase.lastOutcome ? 'done' : 'idle', outcome: phase.lastOutcome }
    // No outcome, whatever the last one was: a published `cancelled` would stop a loop.
    case 'checking': return { state: 'running', outcome: null, checking: true }
    case 'running':
    case 'resuming': return { state: 'running', outcome: null }
    case 'cancelling': return { state: 'idle', outcome: 'cancelled' }
    // Draining after a graceful stop: the tab offers Run again, and the loop
    // is told to keep going (`stopped`).
    case 'stopping': return { state: 'idle', outcome: 'cancelled', stopped: true }
    default: return unreachable(phase)
  }
}

/**
 * The phase a tab starts in. A recovered runtime that is still running (see
 * `normalizeRecoveredRuntime`) means jobs were in flight at the reload: resume
 * them, tracking the blocks that hold a pending job record.
 */
export function initialRunPhase(
  runtime: { isRunning: boolean; runningBlockId: string | null },
  pendingBlockIds: readonly string[],
): RunPhase {
  if (!runtime.isRunning) return IDLE_PHASE
  return { kind: 'resuming', blockIds: [...pendingBlockIds], blockId: runtime.runningBlockId }
}
