import { describe, expect, test } from 'vitest'
import {
  IDLE_PHASE,
  canStartRun,
  initialRunPhase,
  isCurrentRun,
  runtimeOf,
  tabRunOf,
  transitionRun,
  type RunEvent,
  type RunPhase,
} from './run-phase'

const controller = new AbortController()
const running = (runId = 1, blockId: string | null = null): RunPhase => ({ kind: 'running', runId, controller, blockId })
const cancelling = (runId = 1): RunPhase => ({ kind: 'cancelling', runId })
const stopping = (runId = 1): RunPhase => ({ kind: 'stopping', runId })
const resuming = (blockIds: string[] = ['gen'], blockId: string | null = 'gen'): RunPhase => ({ kind: 'resuming', blockIds, blockId })
const idle = (lastOutcome: Extract<RunPhase, { kind: 'idle' }>['lastOutcome'] = null): RunPhase => ({ kind: 'idle', lastOutcome })

const start = (runId: number): RunEvent => ({ type: 'start', runId, controller })

describe('transitionRun', () => {
  test('idle starts a run with no running block yet', () => {
    expect(transitionRun(idle('completed'), start(7))).toEqual(running(7, null))
  })

  test('a run in progress or a resume refuses a second start', () => {
    const r = running(1, 'a')
    expect(transitionRun(r, start(2))).toBe(r)
    const s = resuming()
    expect(transitionRun(s, start(2))).toBe(s)
  })

  test('a new run may start while a cancelled or stopping run is still unwinding', () => {
    expect(transitionRun(cancelling(1), start(2))).toEqual(running(2, null))
    expect(transitionRun(stopping(1), start(2))).toEqual(running(2, null))
  })

  test('blockStarted moves the running block, only for the current run', () => {
    expect(transitionRun(running(1), { type: 'blockStarted', runId: 1, blockId: 'b' })).toEqual(running(1, 'b'))
    const r = running(2, 'x')
    expect(transitionRun(r, { type: 'blockStarted', runId: 1, blockId: 'b' })).toBe(r)
    const c = cancelling(1)
    expect(transitionRun(c, { type: 'blockStarted', runId: 1, blockId: 'b' })).toBe(c)
  })

  test('cancel: a run goes to cancelling, a resume ends cancelled, idle and cancelling stay', () => {
    expect(transitionRun(running(3, 'a'), { type: 'cancel' })).toEqual(cancelling(3))
    expect(transitionRun(resuming(), { type: 'cancel' })).toEqual(idle('cancelled'))
    const i = idle('completed')
    expect(transitionRun(i, { type: 'cancel' })).toBe(i)
    const c = cancelling(3)
    expect(transitionRun(c, { type: 'cancel' })).toBe(c)
  })

  test('stop: a run goes to stopping, a resume ends cancelled, idle and stopping stay', () => {
    expect(transitionRun(running(3, 'a'), { type: 'stop' })).toEqual(stopping(3))
    expect(transitionRun(resuming(), { type: 'stop' })).toEqual(idle('cancelled'))
    const i = idle('completed')
    expect(transitionRun(i, { type: 'stop' })).toBe(i)
    const s = stopping(3)
    expect(transitionRun(s, { type: 'stop' })).toBe(s)
  })

  test('a stopping run may still be cancelled; a cancelling run may not stop', () => {
    expect(transitionRun(stopping(3), { type: 'cancel' })).toEqual(cancelling(3))
    const c = cancelling(3)
    expect(transitionRun(c, { type: 'stop' })).toBe(c)
  })

  test('finished ends the current run with its outcome', () => {
    expect(transitionRun(running(4), { type: 'finished', runId: 4, outcome: 'completed' })).toEqual(idle('completed'))
    expect(transitionRun(running(4), { type: 'finished', runId: 4, outcome: 'failed' })).toEqual(idle('failed'))
  })

  test('a cancelled or stopping run that finishes unwinding ends cancelled whatever it reports', () => {
    expect(transitionRun(cancelling(4), { type: 'finished', runId: 4, outcome: 'completed' })).toEqual(idle('cancelled'))
    expect(transitionRun(stopping(4), { type: 'finished', runId: 4, outcome: 'completed' })).toEqual(idle('cancelled'))
  })

  test('an older run finishing never touches a newer run, a resume or idle', () => {
    for (const phase of [running(5, 'a'), cancelling(5), resuming(), idle('failed')]) {
      expect(transitionRun(phase, { type: 'finished', runId: 4, outcome: 'completed' })).toBe(phase)
    }
  })

  test('resumeSettled ends a resume only', () => {
    expect(transitionRun(resuming(), { type: 'resumeSettled' })).toEqual(idle('resumed'))
    for (const phase of [running(1), cancelling(1), idle()]) {
      expect(transitionRun(phase, { type: 'resumeSettled' })).toBe(phase)
    }
  })
})

describe('checking: preflights run before the run starts', () => {
  const outcomes = [null, 'completed', 'failed', 'cancelled', 'resumed'] as const
  const checking = (runId = 1, lastOutcome: (typeof outcomes)[number] = null): RunPhase => (
    { kind: 'checking', runId, controller, lastOutcome }
  )
  const startChecking = (runId: number): RunEvent => ({ type: 'start', runId, controller, withPreflights: true })
  const passed = (runId: number): RunEvent => ({ type: 'passed', runId })
  const refused = (runId: number): RunEvent => ({ type: 'refused', runId })

  test('a start with preflights checks first and keeps how the last run ended', () => {
    for (const outcome of outcomes) expect(transitionRun(idle(outcome), startChecking(7))).toEqual(checking(7, outcome))
    // The run still unwinding was cancelled, so that is how the last run ended.
    expect(transitionRun(cancelling(1), startChecking(2))).toEqual(checking(2, 'cancelled'))
  })

  test('running and resuming refuse a start with preflights', () => {
    for (const phase of [running(1, 'a'), resuming()]) expect(transitionRun(phase, startChecking(2))).toBe(phase)
  })

  test('passed starts the run it checked, with the same controller', () => {
    expect(transitionRun(checking(3, 'failed'), passed(3))).toEqual(running(3, null))
  })

  test('refused, cancel and stop go back to how the last run ended', () => {
    for (const outcome of outcomes) {
      expect(transitionRun(checking(3, outcome), refused(3))).toEqual(idle(outcome))
      expect(transitionRun(checking(3, outcome), { type: 'cancel' })).toEqual(idle(outcome))
      expect(transitionRun(checking(3, outcome), { type: 'stop' })).toEqual(idle(outcome))
    }
  })

  test('every other event leaves a check as it is', () => {
    const c = checking(3, 'completed')
    const events: RunEvent[] = [
      start(3), start(4), startChecking(3), startChecking(4),
      passed(2), refused(2),
      { type: 'blockStarted', runId: 2, blockId: 'a' }, { type: 'blockStarted', runId: 3, blockId: 'a' },
      { type: 'finished', runId: 2, outcome: 'completed' }, { type: 'finished', runId: 3, outcome: 'failed' },
      { type: 'resumeSettled' },
    ]
    for (const event of events) expect(transitionRun(c, event)).toBe(c)
  })

  test('a late passed or refused changes no other phase, whatever run it names', () => {
    for (const phase of [idle(), idle('completed'), running(3, 'a'), cancelling(3), stopping(3), resuming()]) {
      for (const runId of [2, 3]) {
        expect(transitionRun(phase, passed(runId))).toBe(phase)
        expect(transitionRun(phase, refused(runId))).toBe(phase)
      }
    }
  })

  test('nothing else can start, and no run is current yet', () => {
    expect(canStartRun(checking())).toBe(false)
    expect(isCurrentRun(checking(2), 2)).toBe(false)
  })

  test('the tab bar shows it running and checking; the saved runtime never says a run started', () => {
    expect(tabRunOf(checking(1, 'cancelled'))).toEqual({ state: 'running', outcome: null, checking: true })
    expect(runtimeOf(checking(1, 'completed'))).toEqual({ isRunning: false, runningBlockId: null })
    expect(initialRunPhase(runtimeOf(checking()), ['g1'])).toEqual(IDLE_PHASE)
  })
})

describe('derived views', () => {
  test('canStartRun is true only when idle, or a cancelled or stopping run is unwinding', () => {
    expect([idle(), running(), cancelling(), stopping(), resuming()].map(canStartRun)).toEqual([true, false, true, true, false])
  })

  test('isCurrentRun matches a running, cancelling or stopping run by id', () => {
    expect(isCurrentRun(running(2), 2)).toBe(true)
    expect(isCurrentRun(cancelling(2), 2)).toBe(true)
    expect(isCurrentRun(stopping(2), 2)).toBe(true)
    expect(isCurrentRun(running(3), 2)).toBe(false)
    expect(isCurrentRun(idle(), 2)).toBe(false)
    expect(isCurrentRun(resuming(), 2)).toBe(false)
  })

  test('runtimeOf keeps the persisted runtime shape', () => {
    expect(runtimeOf(idle('completed'))).toEqual({ isRunning: false, runningBlockId: null })
    expect(runtimeOf(running(1, 'b'))).toEqual({ isRunning: true, runningBlockId: 'b' })
    expect(runtimeOf(cancelling())).toEqual({ isRunning: false, runningBlockId: null })
    expect(runtimeOf(stopping())).toEqual({ isRunning: false, runningBlockId: null })
    expect(runtimeOf(resuming(['g'], 'g'))).toEqual({ isRunning: true, runningBlockId: 'g' })
  })

  test('tabRunOf: running and resuming show running, a finished run shows done, cancelling and stopping show idle', () => {
    expect(tabRunOf(idle())).toEqual({ state: 'idle', outcome: null })
    expect(tabRunOf(idle('completed'))).toEqual({ state: 'done', outcome: 'completed' })
    expect(tabRunOf(idle('failed'))).toEqual({ state: 'done', outcome: 'failed' })
    expect(tabRunOf(idle('cancelled'))).toEqual({ state: 'done', outcome: 'cancelled' })
    expect(tabRunOf(idle('resumed'))).toEqual({ state: 'done', outcome: 'resumed' })
    expect(tabRunOf(running())).toEqual({ state: 'running', outcome: null })
    expect(tabRunOf(resuming())).toEqual({ state: 'running', outcome: null })
    expect(tabRunOf(cancelling())).toEqual({ state: 'idle', outcome: 'cancelled' })
    expect(tabRunOf(stopping())).toEqual({ state: 'idle', outcome: 'cancelled', stopped: true })
  })

  test('initialRunPhase: a recovered running runtime resumes the blocks with pending jobs', () => {
    expect(initialRunPhase({ isRunning: false, runningBlockId: null }, [])).toEqual(IDLE_PHASE)
    expect(initialRunPhase({ isRunning: true, runningBlockId: 'g1' }, ['g1', 'g2'])).toEqual(resuming(['g1', 'g2'], 'g1'))
    expect(initialRunPhase({ isRunning: true, runningBlockId: null }, [])).toEqual(resuming([], null))
  })
})
