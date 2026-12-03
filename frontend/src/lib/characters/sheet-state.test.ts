import { describe, expect, it } from 'vitest'
import {
  SHEET_RUN_LABEL,
  SHEET_RUN_MOVE,
  canMoveSheetRun,
  nextSheetRun,
  sheetRetryLabel,
  sheetRunText,
  sheetTileFor,
  type SheetEvent,
  type SheetRun,
  type SheetRunKind,
} from './sheet-state'

const IDLE: SheetRun = { kind: 'idle' }
const RUNNING: SheetRun = { kind: 'running', jobId: 'job_1', progress: 0.4, message: 'Working', resuming: false }
const RESUMED: SheetRun = { kind: 'running', jobId: 'job_9', progress: null, message: null, resuming: true }
const SAVING: SheetRun = { kind: 'saving', output: '/outputs/jobs/job_1/sheet.png', mediaId: null }
/** The save got as far as adding the image to the character; only the marking is left. */
const SAVING_MARKED: SheetRun = { kind: 'saving', output: '/outputs/jobs/job_1/sheet.png', mediaId: 'media_1' }
const FAILED_GENERATE: SheetRun = { kind: 'failed', error: 'The provider refused it.', retry: 'generate', output: null, mediaId: null }
const FAILED_SAVE: SheetRun = { kind: 'failed', error: 'Could not save it.', retry: 'save', output: '/outputs/jobs/job_1/sheet.png', mediaId: null }
const FAILED_MARK: SheetRun = { kind: 'failed', error: 'Could not mark it.', retry: 'save', output: '/outputs/jobs/job_1/sheet.png', mediaId: 'media_1' }

const RUNS: Record<SheetRunKind, SheetRun> = {
  idle: IDLE,
  running: RUNNING,
  saving: SAVING,
  failed: FAILED_SAVE,
}

const EVENTS: SheetEvent[] = [
  { type: 'started' },
  { type: 'started', jobId: 'job_2' },
  { type: 'resumed', jobId: 'job_9' },
  { type: 'progress', progress: 0.7, message: 'Still working' },
  { type: 'generated', output: '/outputs/jobs/job_1/sheet.png' },
  { type: 'uploaded', mediaId: 'media_1' },
  { type: 'stored' },
  { type: 'failed', error: 'Nope.', retry: 'generate' },
  { type: 'failed', error: 'Nope.', retry: 'save' },
  { type: 'stopped' },
  { type: 'dismissed' },
]

/** The state each event leads to, wherever the table lets it happen. */
const TARGET: Record<SheetEvent['type'], SheetRunKind> = {
  started: 'running',
  resumed: 'running',
  progress: 'running',
  generated: 'saving',
  uploaded: 'saving',
  stored: 'idle',
  failed: 'failed',
  stopped: 'idle',
  dismissed: 'idle',
}

describe('the sheet run is a declared machine', () => {
  const KINDS: SheetRunKind[] = ['idle', 'running', 'saving', 'failed']

  it('says, for every state and every event, where it goes', () => {
    expect(Object.keys(SHEET_RUN_MOVE).sort()).toEqual(
      ['dismissed', 'failed', 'generated', 'progress', 'resumed', 'started', 'stopped', 'stored', 'uploaded'],
    )
    const EVENTS_NAMES = ['started', 'resumed', 'progress', 'generated', 'uploaded', 'stored', 'failed', 'stopped', 'dismissed'] as const
    for (const kind of KINDS) {
      // Every state has a way out: some event applies to it.
      expect(EVENTS_NAMES.some((e) => canMoveSheetRun(kind, e)), kind).toBe(true)
    }
    // Two paid or near-paid steps are never skipped or repeated.
    expect(SHEET_RUN_MOVE.stored).toEqual(['saving'])
    expect(SHEET_RUN_MOVE.progress).toEqual(['running'])
    expect(SHEET_RUN_MOVE.failed).toEqual(['running', 'saving'])
    expect(SHEET_RUN_MOVE.started).toContain('failed') // Retry after a failure sends again
    expect(SHEET_RUN_MOVE.started).not.toContain('running') // no second sheet while one is in flight
    expect(SHEET_RUN_MOVE.generated).toContain('failed') // Retry-save re-stores the finished image
    // The marking is its own step: only a save that added the image can be marked.
    expect(SHEET_RUN_MOVE.uploaded).toEqual(['saving'])
  })

  it.each(KINDS.flatMap((kind) => EVENTS.map((event) => [kind, event, `${kind} + ${event.type}`] as const)))(
    '%s: %s',
    (_kind, event) => {
      const run = RUNS[_kind]
      const next = nextSheetRun(run, event)
      if (SHEET_RUN_MOVE[event.type].includes(_kind)) expect(next.kind).toBe(TARGET[event.type])
      else expect(next).toBe(run)
    },
  )
})

describe('what the run holds', () => {
  it('starts a run with no job yet, and one the modal already sent', () => {
    expect(nextSheetRun(IDLE, { type: 'started' })).toEqual({ kind: 'running', jobId: null, progress: null, message: null, resuming: false })
    expect(nextSheetRun(IDLE, { type: 'started', jobId: 'job_2' })).toMatchObject({ kind: 'running', jobId: 'job_2' })
  })

  it('follows a job found after a reload without pretending it sent it', () => {
    const next = nextSheetRun(IDLE, { type: 'resumed', jobId: 'job_9' })
    expect(next).toEqual(RESUMED)
    expect(sheetRunText(next)).toBe(SHEET_RUN_LABEL.running)
  })

  it('fills in the job id and progress as the poll reads them, keeping what it has', () => {
    expect(nextSheetRun(RUNNING, { type: 'progress', progress: 0.7 })).toEqual({ ...RUNNING, progress: 0.7 })
    expect(nextSheetRun(RUNNING, { type: 'progress', jobId: 'job_1b' })).toEqual({ ...RUNNING, jobId: 'job_1b' })
    expect(nextSheetRun(RUNNING, { type: 'progress' })).toEqual(RUNNING)
    // A late answer after the user stopped it.
    expect(nextSheetRun(IDLE, { type: 'progress', progress: 0.9 })).toBe(IDLE)
  })

  it('keeps the finished image through a failed save, so Retry does not pay twice', () => {
    const saving = nextSheetRun(RUNNING, { type: 'generated', output: SAVING.output })
    expect(saving).toEqual(SAVING)
    expect(nextSheetRun(saving, { type: 'failed', error: 'Could not save it.', retry: 'save' })).toEqual(FAILED_SAVE)
    expect(nextSheetRun(FAILED_SAVE, { type: 'generated', output: FAILED_SAVE.output! })).toEqual(SAVING)
    expect(nextSheetRun(FAILED_SAVE, { type: 'dismissed' })).toEqual(IDLE)
  })

  it('records an image the save already added, so a failed marking is not a lost image', () => {
    const saving = nextSheetRun(RUNNING, { type: 'generated', output: SAVING.output })
    expect(saving).toEqual(SAVING) // nothing added yet
    const uploaded = nextSheetRun(saving, { type: 'uploaded', mediaId: 'media_1' })
    expect(uploaded).toEqual(SAVING_MARKED)
    // Before the upload there is no image to remember.
    expect(nextSheetRun(RUNNING, { type: 'uploaded', mediaId: 'media_1' })).toBe(RUNNING)
    // A failure after the upload keeps the image, so Retry marks it instead of uploading again.
    expect(nextSheetRun(uploaded, { type: 'failed', error: 'Could not mark it.', retry: 'save' })).toEqual(FAILED_MARK)
    // Retrying a run whose image is already in the character keeps that image.
    expect(nextSheetRun(FAILED_MARK, { type: 'generated', output: FAILED_MARK.output! })).toEqual(SAVING_MARKED)
    expect(nextSheetRun(SAVING_MARKED, { type: 'stored' })).toEqual(IDLE)
  })

  it('names Retry by what it will do', () => {
    expect(sheetRetryLabel(FAILED_GENERATE)).toBe('Try again')
    expect(sheetRetryLabel(FAILED_SAVE)).toBe('Save it again')
    expect(sheetRetryLabel(FAILED_MARK)).toBe('Mark it as the sheet')
    expect(sheetRetryLabel(RUNNING)).toBe('')
  })

  it('stores the sheet and is idle again', () => {
    expect(nextSheetRun(SAVING, { type: 'stored' })).toEqual(IDLE)
    expect(nextSheetRun(IDLE, { type: 'stored' })).toBe(IDLE)
    expect(nextSheetRun(RUNNING, { type: 'stored' })).toBe(RUNNING)
  })

  it('ends a run the user stopped, and a failure of the generation itself', () => {
    expect(nextSheetRun(RUNNING, { type: 'stopped' })).toEqual(IDLE)
    expect(nextSheetRun(RUNNING, { type: 'failed', error: 'The provider refused it.', retry: 'generate' })).toEqual(FAILED_GENERATE)
    expect(nextSheetRun(FAILED_GENERATE, { type: 'started', jobId: 'job_3' })).toMatchObject({ kind: 'running', jobId: 'job_3' })
  })
})

describe('what the panel shows', () => {
  it('shows the generating preview while a run is in flight, sheet or not', () => {
    expect(sheetTileFor(false, IDLE)).toBe('empty')
    expect(sheetTileFor(true, IDLE)).toBe('ready')
    expect(sheetTileFor(false, RUNNING)).toBe('generating')
    expect(sheetTileFor(true, RUNNING)).toBe('generating')
    expect(sheetTileFor(true, SAVING)).toBe('saving')
    expect(sheetTileFor(false, FAILED_GENERATE)).toBe('empty')
    expect(sheetTileFor(true, FAILED_SAVE)).toBe('ready')
  })

  it('says what is happening, in the provider’s words when it has any', () => {
    expect(sheetRunText(IDLE)).toBe('')
    expect(sheetRunText(RUNNING)).toBe('Working')
    expect(sheetRunText(RESUMED)).toBe(SHEET_RUN_LABEL.running)
    expect(sheetRunText(SAVING)).toBe(SHEET_RUN_LABEL.saving)
    expect(sheetRunText(FAILED_GENERATE)).toBe('The provider refused it.')
  })
})
