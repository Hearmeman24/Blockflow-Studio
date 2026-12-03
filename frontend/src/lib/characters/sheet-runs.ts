'use client'

/**
 * The sheet runs that exist right now, outside any component.
 *
 * A paid sheet outlives the box that started it: the user can switch to another
 * character, leave the page or reload while it generates. So a run belongs to
 * the character and not to a component - the box only reads it
 * (`sheetRunSnapshot`) and asks for things (`startSheetRun`, `stopSheetRun`).
 * Leaving a character drops nothing; coming back finds the same run, and when
 * the job ends its image is stored on the character it was made for, whoever is
 * on screen by then, once only.
 *
 * `sheet-state.ts` is what each event means; this file only keeps one record
 * per character, runs its work, and tells the listeners the state changed.
 */
import { isAbortError } from '@/lib/abort'
import { probeMedia } from '@/lib/byok/probe-media'
import {
  cancelResumedGeneration,
  jobOutcome,
  resumeGeneration,
  runGeneration,
  type GenerationOutputValue,
  type RunUpdate,
} from '@/lib/byok/run-generation'
import type { GenerationRequest } from '@/lib/byok/types'
import { errorMessage } from '@/lib/resource'
import type { JobSnapshot } from '@/lib/types'
import type { CharactersState } from './use-characters'
import { sheetFileName, sheetRunLabel } from './sheet'
import { nextSheetRun, type SheetEvent, type SheetRun } from './sheet-state'

/** The pending-job key of a character's sheet run: no pipeline block can have it. */
export function sheetBlockId(characterId: string): string {
  return `character_sheet_${characterId}`
}

const REQUEST_SUFFIX = '_sheet_request_v1'

function requestKey(characterId: string): string {
  return `block_${sheetBlockId(characterId)}${REQUEST_SUFFIX}`
}

function loadSheetRequest(characterId: string): GenerationRequest | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = sessionStorage.getItem(requestKey(characterId))
    return raw ? (JSON.parse(raw) as GenerationRequest) : null
  } catch {
    return null
  }
}

function saveSheetRequest(characterId: string, request: GenerationRequest): void {
  try {
    sessionStorage.setItem(requestKey(characterId), JSON.stringify(request))
  } catch {
    // A run that cannot remember its request can still make a new one.
  }
}

function clearSheetRequest(characterId: string): void {
  try {
    sessionStorage.removeItem(requestKey(characterId))
  } catch {
    // Nothing to do.
  }
}

/**
 * What a run needs from the screen: the two character calls that store the
 * sheet, and a way to tell the screen it happened. They come from a hook, so
 * they are read when the work runs, not when the run started.
 */
export interface SheetRunHooks {
  actions: () => Pick<CharactersState, 'uploadMedia' | 'update'>
  /** The character's name, for the name of the run the backend records. */
  characterName: () => string
  /** After the sheet is stored, so the box shows it. */
  onStored: () => void
}

/** The finished image's `/outputs/...` path, whatever the job returned. */
export function firstOutputLocal(value: GenerationOutputValue): string | null {
  const first = Array.isArray(value) ? value[0] : value
  return first?.local || null
}

/** The finished sheet, read back so it can be uploaded as a character file. */
async function sheetFile(output: string, model: string | undefined): Promise<File> {
  const res = await fetch(output)
  if (!res.ok) throw new Error(`The finished sheet could not be read (HTTP ${res.status}).`)
  const blob = await res.blob()
  if (!blob.size) throw new Error('The finished sheet was empty.')
  return new File([blob], sheetFileName(model ?? ''), { type: blob.type || 'image/png' })
}

const saveFailed = (err: unknown) => `The sheet was made but could not be saved: ${errorMessage(err)}`
const markFailed = (err: unknown) =>
  `The sheet is in this character's images, but it could not be marked as the sheet: ${errorMessage(err)}`

/** Finished images being stored right now, so one sheet is added once, not twice. */
const inflightStores = new Map<string, Promise<void>>()

interface SheetRunRecord {
  characterId: string
  state: SheetRun
  /** The last request sent, so a rebuilt box can offer the right Replace and Retry. */
  request: GenerationRequest | null
  controller: AbortController | null
  /** Set once this character's pending job has been taken up, or found absent. */
  followed: boolean
  hooks: SheetRunHooks
  listeners: Set<(state: SheetRun) => void>
}

const records = new Map<string, SheetRunRecord>()

/** What a character with no sheet run shows: nothing. A stable value, so a reader can compare it. */
export const IDLE_SHEET_RUN: SheetRun = { kind: 'idle' }

const IDLE = IDLE_SHEET_RUN

function notify(record: SheetRunRecord): void {
  for (const listener of record.listeners) listener(record.state)
}

/** Apply one event through the declared machine and tell whoever is watching. */
function send(record: SheetRunRecord, event: SheetEvent): void {
  record.state = nextSheetRun(record.state, event)
  notify(record)
}

function recordFor(characterId: string, hooks?: SheetRunHooks): SheetRunRecord {
  const existing = records.get(characterId)
  if (existing) {
    if (hooks) existing.hooks = hooks
    return existing
  }
  const record: SheetRunRecord = {
    characterId,
    state: IDLE,
    request: loadSheetRequest(characterId),
    controller: null,
    followed: false,
    // A record is only asked for work while something is on screen to ask.
    hooks: hooks ?? {
      actions: () => { throw new Error('The sheet run has no screen to store through.') },
      characterName: () => '',
      onStored: () => undefined,
    },
    listeners: new Set(),
  }
  records.set(characterId, record)
  return record
}

/** How a job ended: store its image on its character, or say why there is none. */
function settle(record: SheetRunRecord, job: JobSnapshot): void {
  const outcome = jobOutcome(job, 'image')
  if (outcome.kind !== 'output') {
    send(record, { type: 'failed', error: outcome.error, retry: 'generate' })
    return
  }
  const local = firstOutputLocal(outcome.value)
  if (!local) {
    send(record, { type: 'failed', error: 'The job finished without an image.', retry: 'generate' })
    return
  }
  void store(record, local, job.model)
}

/** How a run was lost: a stop returns to idle, anything else is the failure to show. */
function lost(record: SheetRunRecord, err: unknown): void {
  if (isAbortError(err)) send(record, { type: 'stopped' })
  else send(record, { type: 'failed', error: errorMessage(err), retry: 'generate' })
}

/**
 * Turn a finished image into the character's sheet: add it as one more image
 * reference, then mark that image as the sheet. Two records following one
 * finished job share one store, so the image is never added twice.
 *
 * The two steps are kept apart on purpose. When the adding worked and the
 * marking did not, the failure remembers the image's id (`uploaded`), and Retry
 * marks that image instead of adding a second copy of it.
 */
function store(record: SheetRunRecord, output: string, model?: string, knownMediaId?: string | null): Promise<void> {
  const already = inflightStores.get(output)
  if (already) {
    return already.then(
      () => send(record, { type: 'stored' }),
      (err: unknown) => send(record, { type: 'failed', error: saveFailed(err), retry: 'save', output }),
    )
  }
  send(record, { type: 'generated', output })
  const task = (async () => {
    const mediaId = knownMediaId ?? (await addToCharacter(record, output, model))
    await markAsSheet(record, mediaId)
  })()
  inflightStores.set(output, task)
  const forget = () => {
    // One entry per finished image, not for the page's whole life: once it has
    // settled, nothing settles it again except an explicit "Save it again".
    if (inflightStores.get(output) === task) inflightStores.delete(output)
  }
  task.then(
    () => {
      forget()
      send(record, { type: 'stored' })
    },
    (err: unknown) => {
      forget()
      // The machine knows whether the image was added; the message says which half failed.
      const added = record.state.kind === 'saving' ? record.state.mediaId : null
      send(record, {
        type: 'failed',
        error: added ? markFailed(err) : saveFailed(err),
        retry: 'save',
        output,
        ...(added ? { mediaId: added } : {}),
      })
    },
  )
  return task
}

/** Add the finished image to the character's own images. Its id is remembered at once. */
async function addToCharacter(record: SheetRunRecord, output: string, model?: string): Promise<string> {
  const file = await sheetFile(output, model)
  const meta = await probeMedia(file, 'image')
  const { media } = await record.hooks.actions().uploadMedia(record.characterId, file, 'image', meta)
  send(record, { type: 'uploaded', mediaId: media.id })
  return media.id
}

/** Point the character at that image as its sheet. */
async function markAsSheet(record: SheetRunRecord, mediaId: string): Promise<void> {
  await record.hooks.actions().update(record.characterId, { sheet_id: mediaId })
  clearSheetRequest(record.characterId)
  record.hooks.onStored()
}

/** Forward the job's progress to the record that started it, while it is the current one. */
function progressOf(record: SheetRunRecord, current: AbortController | null) {
  return (update: RunUpdate) => {
    if (current && record.controller !== current) return
    send(record, {
      type: 'progress',
      ...(update.jobId ? { jobId: update.jobId } : {}),
      progress: update.progress ?? null,
      message: update.message ?? null,
    })
  }
}

/** Send a sheet request the modal built. Leaving the screen afterwards drops nothing. */
export function startSheetRun(characterId: string, hooks: SheetRunHooks, request: GenerationRequest): void {
  const record = recordFor(characterId, hooks)
  const blockId = sheetBlockId(characterId)
  record.followed = true
  record.request = request
  saveSheetRequest(characterId, request)
  const own = new AbortController()
  record.controller = own
  send(record, { type: 'started' })
  runGeneration({
    blockId,
    request,
    signal: own.signal,
    source: 'character_sheet',
    label: sheetRunLabel(hooks.characterName()),
    characterId,
    onUpdate: progressOf(record, own),
  })
    .then((job) => {
      if (!own.signal.aborted) settle(record, job)
    })
    .catch((err) => lost(record, err))
    .finally(() => {
      if (record.controller === own) record.controller = null
    })
}

/**
 * Take up this character's sheet job if one is still running - after a reload,
 * or after the user left for another character and came back. Following a job is
 * not a new run and cancels nothing: the user already paid for it, and its image
 * is stored even if no box is on screen when it ends.
 */
export function followSheetRun(characterId: string, hooks: SheetRunHooks): void {
  const record = recordFor(characterId, hooks)
  if (record.followed) return
  record.followed = true
  const resumed = resumeGeneration({ blockId: sheetBlockId(characterId), onUpdate: progressOf(record, null) })
  if (!resumed) return
  send(record, { type: 'resumed', jobId: resumed.jobId })
  resumed.promise.then((job) => settle(record, job)).catch((err) => lost(record, err))
}

/** Do what the last failure offered: send the request again, or store the finished image. */
export function retrySheetRun(characterId: string, hooks: SheetRunHooks): void {
  const record = recordFor(characterId, hooks)
  const current = record.state
  if (current.kind === 'failed' && current.retry === 'save' && current.output) {
    // A run that already added its image only marks it; the rest starts over.
    void store(record, current.output, record.request?.model, current.mediaId)
    return
  }
  if (record.request) startSheetRun(characterId, hooks, record.request)
}

/** Stop following this run and cancel its job. */
export function stopSheetRun(characterId: string): void {
  const record = records.get(characterId)
  if (!record) return
  if (record.controller) record.controller.abort()
  else if (record.state.kind === 'running' && record.state.jobId) {
    cancelResumedGeneration(sheetBlockId(characterId), record.state.jobId)
  }
  send(record, { type: 'stopped' })
}

export function dismissSheetRun(characterId: string): void {
  const record = records.get(characterId)
  if (record) send(record, { type: 'dismissed' })
}

/** Forget everything about a character's sheet run: the character is gone. */
export function dropSheetRun(characterId: string): void {
  records.delete(characterId)
  clearSheetRequest(characterId)
}

export function lastSheetRequest(characterId: string): GenerationRequest | null {
  return records.get(characterId)?.request ?? loadSheetRequest(characterId)
}

/** What to show for this character right now: its run, or none. */
export function sheetRunSnapshot(characterId: string): SheetRun {
  return records.get(characterId)?.state ?? IDLE
}

/** Hear about this character's run. Stable per character, so a component can subscribe with it. */
export function subscribeSheetRun(
  characterId: string,
): (listener: (state: SheetRun) => void) => () => void {
  return (listener) => {
    const record = recordFor(characterId)
    record.listeners.add(listener)
    return () => record.listeners.delete(listener)
  }
}
