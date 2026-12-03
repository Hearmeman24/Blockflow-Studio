/**
 * The one run that makes a character's sheet: a state, the events it answers,
 * and one table saying which state each event moves each state to.
 * `@/lib/characters/sheet.ts` builds the request; `sheet-runs.ts` is the only
 * writer, and it keeps one state per character outside any component.
 *
 * The generation and the storing of its output are separate states on purpose:
 * a job that completed but whose file could not be saved must not be sent
 * again, so a failure carries what its Retry does - send again, or save again.
 */
export type SheetRunKind = 'idle' | 'running' | 'saving' | 'failed'

export type SheetRun =
  | { kind: 'idle' }
  | { kind: 'running'; jobId: string | null; progress: number | null; message: string | null; resuming: boolean }
  /** Saving is two steps: add the image to the character, then mark it. `mediaId` is
   *  the id once it is added, so a failure between them knows what is already there. */
  | { kind: 'saving'; output: string; mediaId: string | null }
  | { kind: 'failed'; error: string; retry: 'generate' | 'save'; output: string | null; mediaId: string | null }

export type SheetEvent =
  /** The modal generated: the request is being sent, or the job already exists. */
  | { type: 'started'; jobId?: string }
  /** A run found after a reload: it is followed, never sent again. */
  | { type: 'resumed'; jobId: string }
  | { type: 'progress'; jobId?: string; progress?: number | null; message?: string | null }
  /** The job made the image; it is now being stored on the character. Retrying a run
   *  whose image is already added (`mediaId`) keeps it and only marks it again. */
  | { type: 'generated'; output: string }
  /** The image is one of the character's images now; only the marking is left. */
  | { type: 'uploaded'; mediaId: string }
  /** The image is on the character and marked as its sheet. */
  | { type: 'stored' }
  /** `retry` says what the Retry button does: `generate` sends again, `save` stores
   *  `output` again - or, when the run knows its `mediaId`, marks that image. */
  | { type: 'failed'; error: string; retry: 'generate' | 'save'; output?: string; mediaId?: string }
  /** Stop following it; cancelling the job itself is the caller's doing. */
  | { type: 'stopped' }
  /** Close the failure message. */
  | { type: 'dismissed' }

/** For each event, the states it applies to. Anywhere else the event is ignored. */
export const SHEET_RUN_MOVE: Record<SheetEvent['type'], readonly SheetRunKind[]> = {
  started: ['idle', 'failed'],
  resumed: ['idle', 'failed'],
  progress: ['running'],
  generated: ['running', 'failed'],
  uploaded: ['saving'],
  stored: ['saving'],
  failed: ['running', 'saving'],
  stopped: ['running'],
  dismissed: ['failed'],
}

export function canMoveSheetRun(from: SheetRunKind, event: SheetEvent['type']): boolean {
  return SHEET_RUN_MOVE[event].includes(from)
}

/** What the panel says for a state; nothing moves on its own. */
export const SHEET_RUN_LABEL: Record<SheetRunKind, string> = {
  idle: '',
  running: 'Generating the sheet',
  saving: 'Saving the sheet',
  failed: 'The sheet did not finish',
}

/**
 * The next state for an event, or `run` itself when the table says the event
 * does not apply here (a late progress after a stop, a second 'stored'). Pure.
 */
export function nextSheetRun(run: SheetRun, event: SheetEvent): SheetRun {
  if (!canMoveSheetRun(run.kind, event.type)) return run
  switch (event.type) {
    case 'started':
    case 'resumed': {
      const jobId = event.type === 'started' ? event.jobId ?? null : event.jobId
      return { kind: 'running', jobId, progress: null, message: null, resuming: event.type === 'resumed' }
    }
    case 'progress': {
      // The table above says only a running run gets here; TypeScript needs the check.
      if (run.kind !== 'running') return run
      return {
        ...run,
        jobId: event.jobId ?? run.jobId,
        progress: event.progress === undefined ? run.progress : event.progress,
        message: event.message === undefined ? run.message : event.message,
      }
    }
    case 'generated': {
      // Retrying a run whose image the character already holds keeps that id.
      const mediaId = run.kind === 'failed' || run.kind === 'saving' ? run.mediaId : null
      return { kind: 'saving', output: event.output, mediaId }
    }
    case 'uploaded': {
      // The table above says only a saving run gets here; TypeScript needs the check.
      if (run.kind !== 'saving') return run
      return { ...run, mediaId: event.mediaId }
    }
    case 'stored':
    case 'stopped':
      return { kind: 'idle' }
    case 'dismissed':
      return { kind: 'idle' }
    case 'failed':
      return {
        kind: 'failed',
        error: event.error,
        retry: event.retry,
        output: event.output ?? (run.kind === 'saving' ? run.output : null),
        mediaId: event.mediaId ?? (run.kind === 'saving' || run.kind === 'failed' ? run.mediaId : null),
      }
  }
}

/** What the Retry button offers: pay again, store the finished image, or only mark it. */
export function sheetRetryLabel(run: SheetRun): string {
  if (run.kind !== 'failed') return ''
  if (run.retry !== 'save') return 'Try again'
  return run.mediaId ? 'Mark it as the sheet' : 'Save it again'
}

/**
 * What the tile shows: the generating preview while a run is in flight, the
 * sheet once the character has one, the empty box otherwise. A failure is
 * shown over whatever the character already has, never instead of it.
 */
export type SheetTile = 'generating' | 'saving' | 'ready' | 'empty'

export function sheetTileFor(hasSheet: boolean, run: SheetRun): SheetTile {
  if (run.kind === 'running') return 'generating'
  if (run.kind === 'saving') return 'saving'
  return hasSheet ? 'ready' : 'empty'
}

/** The one line under the tile: what is happening now, or why nothing is. */
export function sheetRunText(run: SheetRun): string {
  switch (run.kind) {
    case 'idle':
      return ''
    case 'running':
      return run.message?.trim() || SHEET_RUN_LABEL.running
    case 'saving':
      return SHEET_RUN_LABEL.saving
    case 'failed':
      return run.error
  }
}
