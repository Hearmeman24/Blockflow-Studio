/**
 * Runs of the Remote ComfyUI block, without React: what stops a run, the
 * request, the one submit and the job it starts, and what a job says. Polling,
 * cancelling and rejoining after a reload are the generation blocks' own
 * (`lib/byok/run-generation.ts`).
 */
import { abortError as cancelled } from '@/lib/abort'
import { cancelJob, newClientRequestId } from '@/lib/byok/api'
import { upstreamReferences } from '@/lib/byok/references'
import { followSubmittedJob, type FollowJobOptions } from '@/lib/byok/run-generation'
import type { MutationState } from '@/lib/mutation'
import type { Resource } from '@/lib/resource'
import { TERMINAL_JOB_STATUSES } from '@/lib/status'
import type { JobSnapshot } from '@/lib/types'
import { RemoteComfyuiError, fetchPipelineJobs, submitRun } from './api'
import { controlDraft, readControl, type ControlDrafts } from './controls'
import { loraRequest, type LoraRow } from './loras'
import {
  REMOTE_OUTPUT_KINDS,
  type Readiness,
  type RemoteInput,
  type RemoteInputKind,
  type RemoteOutputKind,
  type RemoteRunCheck,
  type RemoteRunRequest,
  type RemoteWorkflow,
  type RunIssue,
  type WorkflowList,
} from './types'

// ---- Before a run ----

export function kindWithArticle(kind: RemoteInputKind): string {
  switch (kind) {
    case 'text': return 'a prompt'
    case 'image': return 'an image'
    case 'video': return 'a video'
    case 'audio': return 'an audio file'
    default: {
      const unknown: never = kind
      return unknown
    }
  }
}

const PLURAL: Record<RemoteInputKind, string> = { text: 'prompts', image: 'images', video: 'videos', audio: 'audio files' }

/** "1 image" or "at most 9 images". */
export function mostFiles({ kind, max }: RemoteInput): string {
  return max === 1 ? `1 ${kind}` : `at most ${max} ${PLURAL[kind]}`
}

/**
 * "at least one image, video or audio", when the workflow needs a file of any
 * kind and no block before it gives one. How many files a source gives is
 * known only once it has run, so the backend checks the number.
 */
export function missingFiles(workflow: RemoteWorkflow, hasSource: (kind: RemoteInputKind) => boolean): string | null {
  const kinds = workflow.inputs.map((i) => i.kind).filter((kind) => kind !== 'text')
  if (workflow.min_files === 0 || kinds.some(hasSource)) return null
  return `at least one ${kinds.join(', ').replace(/, (\w+)$/, ' or $1')}`
}

/**
 * How the block is tied to the run it shows. `recovering`: a reload came
 * before the submit was answered, so its job is being looked for.
 * `reattached`: following a job after a reload. Either one stops a new run of
 * the pipeline, so the same click never becomes two jobs.
 */
export const RUN_LINKS = ['none', 'runner', 'recovering', 'reattached'] as const
export type RunLink = (typeof RUN_LINKS)[number]
export const RUN_LINK_EVENTS = ['start', 'recover', 'reattach', 'end'] as const
export type RunLinkEvent = (typeof RUN_LINK_EVENTS)[number]

const NEXT_LINK: Record<RunLink, Record<RunLinkEvent, RunLink>> = {
  none: { start: 'runner', recover: 'recovering', reattach: 'reattached', end: 'none' },
  runner: { start: 'runner', recover: 'runner', reattach: 'runner', end: 'none' },
  recovering: { start: 'runner', recover: 'recovering', reattach: 'reattached', end: 'none' },
  reattached: { start: 'runner', recover: 'reattached', reattach: 'reattached', end: 'none' },
}

export function nextLink(link: RunLink, event: RunLinkEvent): RunLink {
  return NEXT_LINK[link][event]
}

export interface BlockerState {
  list: Resource<WorkflowList>
  refresh: MutationState
  workflowId: string | null
  readiness: Resource<Readiness>
  drafts: ControlDrafts
  /** What `loraErrors` found. */
  loraProblems: readonly string[]
  /** The block's own prompt has text, or a block before it gives one. */
  hasPrompt: boolean
  /** A block before it gives this kind, also when it has not run yet. */
  hasSource: (kind: RemoteInputKind) => boolean
  /** How many files of this kind loaders give. 0 when another block makes them: its last result may be old. */
  loaded: (kind: RemoteInputKind) => number
  link: RunLink
}

const GONE = 'is set to a workflow that is not on the connected pod'

function linkBlocker(link: RunLink): string | null {
  switch (link) {
    case 'none':
    case 'runner': return null
    case 'recovering': return 'is still looking for the run it started before the page was reloaded'
    case 'reattached': return 'is still following the run it started before the page was reloaded'
    default: {
      const unknown: never = link
      return unknown
    }
  }
}

function readinessBlocker(readiness: Resource<Readiness>): string | null {
  switch (readiness.kind) {
    case 'loading': return 'is still checking whether the pod is ready'
    case 'error': return 'could not check whether the pod is ready'
    case 'ready': break
    default: {
      const unknown: never = readiness
      return unknown
    }
  }
  const { status } = readiness.data
  switch (status) {
    case 'ready': return null
    case 'checking': return 'is still checking whether the pod is ready'
    case 'missing': return 'is missing something on the pod'
    case 'cannot_connect': return "can't connect to the pod"
    case 'unavailable': return GONE
    default: {
      const unknown: never = status
      return unknown
    }
  }
}

function invalidControls(workflow: RemoteWorkflow, drafts: ControlDrafts): string[] {
  return workflow.controls.flatMap((control) => {
    const read = readControl(control, controlDraft(drafts, control.name))
    return read.ok ? [] : [read.message]
  })
}

/**
 * Why a run would fail here, so that an earlier block spends nothing first.
 * Worded to follow the block's name; the first reason hides the later ones.
 */
export function runBlockers(state: BlockerState): string[] {
  const link = linkBlocker(state.link)
  if (link) return [link]
  if (state.list.kind === 'loading' || state.refresh.kind === 'pending') return ['is still reading the workflows on the pod']
  if (state.list.kind === 'error' || state.refresh.kind === 'error') return ["can't read the workflows on the pod"]
  const { workflows, incomplete } = state.list.data
  if (incomplete) return ["can't read every workflow on the pod"]
  if (state.workflowId === null) return ['needs a workflow']
  const workflow = workflows.find((w) => w.id === state.workflowId)
  if (!workflow) return [GONE]
  const notReady = readinessBlocker(state.readiness)
  if (notReady) return [notReady]

  const blockers = [
    ...invalidControls(workflow, state.drafts).map((message) => `has a setting to fix: ${message}`),
    ...state.loraProblems.map((message) => `has a LoRA to fix: ${message}`),
  ]
  for (const input of workflow.inputs) {
    if (input.kind === 'text') {
      if (input.min > 0 && !state.hasPrompt) blockers.push('needs a prompt')
    } else if (state.loaded(input.kind) > input.max) {
      blockers.push(`takes ${mostFiles(input)}, and ${state.loaded(input.kind)} are coming in`)
    } else if (input.min > 0 && !state.hasSource(input.kind)) {
      blockers.push(`needs ${kindWithArticle(input.kind)} from a block before it`)
    }
  }
  const missing = missingFiles(workflow, state.hasSource)
  if (missing) blockers.push(`needs ${missing} from a block before it`)
  return blockers
}

function mediaValue(
  input: RemoteInput & { kind: Exclude<RemoteInputKind, 'text'> },
  inputs: Record<string, unknown>,
): string | string[] | null {
  const refs = upstreamReferences(inputs, [input.kind])
  if (refs.length > input.max) throw new Error(`This workflow takes ${mostFiles(input)}, and ${refs.length} arrived.`)
  if (refs.length === 0) {
    if (input.min > 0) throw new Error(`This workflow needs ${kindWithArticle(input.kind)}, and none arrived.`)
    return null
  }
  const files = refs.map(({ local }) => {
    if (!local) throw new Error(`The ${input.kind} that arrived is not saved on this computer, so it can't be sent to the pod.`)
    return local
  })
  return input.max === 1 ? files[0] : files
}

/** What the user is looking at: `pod` and the workflow come from the list on screen. */
export interface RunDraft {
  workflow: RemoteWorkflow
  pod: string
  drafts: ControlDrafts
  loras: readonly LoraRow[]
}

/** Everything in a request but its inputs. Throws the first thing that is wrong with it. */
function requestWith(
  { workflow, pod, drafts, loras }: RunDraft,
  inputs: RemoteRunRequest['inputs'],
): RemoteRunRequest {
  const settings: RemoteRunRequest['settings'] = {}
  for (const control of workflow.controls) {
    const read = readControl(control, controlDraft(drafts, control.name))
    if (!read.ok) throw new Error(read.message)
    settings[control.name] = read.value
  }
  return {
    workflow_id: workflow.id, pod, digest: workflow.digest, inputs, settings,
    loras: workflow.loras ? loraRequest(loras, workflow.loras) : [],
  }
}

/** The request for the inputs a run gets. Throws what is wrong with them. */
export function buildRunRequest(
  { prompt, inputs, ...draft }: RunDraft & { prompt: string; inputs: Record<string, unknown> },
): RemoteRunRequest {
  const values: RemoteRunRequest['inputs'] = {}
  for (const input of draft.workflow.inputs) {
    const { kind } = input
    if (kind === 'text') {
      const text = prompt.trim()
      if (text) values[input.name] = text
      else if (input.min > 0) throw new Error('This workflow needs a prompt.')
    } else {
      const value = mediaValue({ ...input, kind }, inputs)
      if (value !== null) values[input.name] = value
    }
  }
  return requestWith(draft, values)
}

/**
 * The same request before any block has run. What an earlier block gives has
 * no value yet, or only an old one, so it is sent by name alone. `prompt` is
 * null when it comes from an earlier block.
 */
export function buildRunCheck(
  { prompt, hasSource, ...draft }: RunDraft & { prompt: string | null; hasSource: BlockerState['hasSource'] },
): RemoteRunCheck {
  const values: RemoteRunRequest['inputs'] = {}
  const pending: string[] = []
  for (const { name, kind } of draft.workflow.inputs) {
    if (kind === 'text' ? prompt === null : hasSource(kind)) pending.push(name)
    else if (kind === 'text' && prompt?.trim()) values[name] = prompt.trim()
  }
  return { ...requestWith(draft, values), pending_inputs: pending }
}

// ---- One submit ----

export const LOST_RUN = 'BlockFlow did not confirm that this run started, so it may be running on the pod. '
  + 'It was not sent again. Check the queue in ComfyUI before you run it again.'

/** A submit whose reply has not arrived, kept for a reload. `cancelled`: cancel its job when it is found. */
export interface PendingSubmit {
  clientRequestId: string
  cancelled: boolean
}

const submitKey = (blockId: string) => `block_${blockId}_remote_submit`

export function loadPendingSubmit(blockId: string): PendingSubmit | null {
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(submitKey(blockId)) ?? 'null')
    if (!raw || typeof raw !== 'object') return null
    const { clientRequestId, cancelled } = raw as Record<string, unknown>
    return typeof clientRequestId === 'string' && clientRequestId ? { clientRequestId, cancelled: cancelled === true } : null
  } catch {
    return null
  }
}

function savePendingSubmit(blockId: string, pending: PendingSubmit): void {
  try {
    sessionStorage.setItem(submitKey(blockId), JSON.stringify(pending))
  } catch {
    // Without storage only a reload during the submit is not covered.
  }
}

/** Only the named submit: a newer one keeps its record. */
export function clearPendingSubmit(blockId: string, clientRequestId: string): void {
  if (loadPendingSubmit(blockId)?.clientRequestId !== clientRequestId) return
  try {
    sessionStorage.removeItem(submitKey(blockId))
  } catch {
    // ignore storage errors
  }
}

export function markSubmitCancelled(blockId: string, clientRequestId: string): void {
  if (loadPendingSubmit(blockId)?.clientRequestId === clientRequestId) {
    savePendingSubmit(blockId, { clientRequestId, cancelled: true })
  }
}

// Longer than a submit can take: it checks the whole pod before it makes the job.
const LOOKUPS = 30
const LOOKUP_INTERVAL_MS = 3000

/** The job a submit made, by its request id, whatever its status. Null when none appears. */
export async function findRun(
  clientRequestId: string,
  { intervalMs = LOOKUP_INTERVAL_MS, signal }: { intervalMs?: number; signal?: AbortSignal } = {},
): Promise<JobSnapshot | null> {
  for (let i = 0; i < LOOKUPS; i++) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, intervalMs))
    if (signal?.aborted) return null
    try {
      const job = (await fetchPipelineJobs(signal)).find((j) => (
        j.provider === 'remote_comfyui' && j.request?.client_request_id === clientRequestId
      ))
      if (job) return job
    } catch {
      // BlockFlow may be restarting; the next lookup tries again.
    }
  }
  return null
}

// Errors that don't say whether the backend took the request.
const UNCLEAR = new Set(['network', 'malformed_response'])

export interface RemoteRunOptions extends Omit<FollowJobOptions, 'job'> {
  request: RemoteRunRequest
  lookupIntervalMs?: number
}

const abortError = () => cancelled('Run cancelled')

/**
 * Submit once and follow the job until it ends. Rejects with an AbortError
 * when cancelled, and with a `RemoteComfyuiError` when refused.
 *
 * The submit itself is not aborted: its job may exist before the reply says
 * so. After a cancel the reply is still read, and the job cancelled. A lost
 * reply is settled by looking the job up, never by sending the request again.
 */
export async function startRemoteRun({ request, lookupIntervalMs, ...follow }: RemoteRunOptions): Promise<JobSnapshot> {
  const { blockId, signal, onJob } = follow
  if (signal.aborted) throw abortError()
  const clientRequestId = newClientRequestId()
  const onAbort = () => markSubmitCancelled(blockId, clientRequestId)
  savePendingSubmit(blockId, { clientRequestId, cancelled: false })
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    let job: JobSnapshot | null
    try {
      job = await submitRun({ ...request, client_request_id: clientRequestId })
    } catch (err) {
      if (err instanceof RemoteComfyuiError && !UNCLEAR.has(err.kind)) throw err
      job = await findRun(clientRequestId, { intervalMs: lookupIntervalMs })
      if (!job) throw new RemoteComfyuiError(LOST_RUN, 'lost_run')
    }
    onJob?.(job)
    // Stores the job id (or cancels the job) before it first waits, so the
    // submit's record can go: one of the two always covers a reload.
    const following = followSubmittedJob({ ...follow, job })
    if (!signal.aborted) clearPendingSubmit(blockId, clientRequestId)
    return await following
  } catch (err) {
    if (signal.aborted) throw abortError()
    throw err
  } finally {
    signal.removeEventListener('abort', onAbort)
    clearPendingSubmit(blockId, clientRequestId)
  }
}

// ---- What a job says ----

const TERMINAL: ReadonlySet<string> = new Set(TERMINAL_JOB_STATUSES)

/** The newer of two snapshots of one job: the stream and the poll can arrive out of order. */
export function newerJob(current: JobSnapshot | null, next: JobSnapshot): JobSnapshot {
  if (!current || current.job_id !== next.job_id) return next
  if (next.updated_at < current.updated_at) return current
  // A job that ended stays ended; only its message can still change (a cancel's result).
  return TERMINAL.has(current.status) && next.status !== current.status ? current : next
}

export const CANCEL_UNKNOWN = 'BlockFlow could not confirm the cancel. The job may still be running on the pod.'

export type CancelOutcome = { kind: 'waiting' } | { kind: 'ask_again' } | { kind: 'done'; text: string }

/** What a job says after a cancel. The backend replaces "Cancelled" once the pod has answered, or has not. */
export function cancelOutcome(job: JobSnapshot): CancelOutcome {
  switch (job.status) {
    case 'QUEUED':
    case 'RUNNING':
      return { kind: 'ask_again' } // the cancel request did not arrive
    case 'CANCELLED':
      return job.message && job.message !== 'Cancelled' ? { kind: 'done', text: job.message } : { kind: 'waiting' }
    case 'COMPLETED':
      return { kind: 'done', text: 'The job had already finished. Its result is in the output folder, but this run does not use it.' }
    case 'FAILED':
    case 'TIMED_OUT':
      return { kind: 'done', text: job.message ?? CANCEL_UNKNOWN }
    default: {
      const unknown: never = job.status
      return unknown
    }
  }
}

/** Ask for a cancel again; for a job whose first request may not have arrived. */
export function askCancelAgain(jobId: string): void {
  void cancelJob(jobId)
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Read from the job, so a reload needs no workflow list. */
export function outputKindOf(job: JobSnapshot): RemoteOutputKind {
  const output = job.request?.output
  const kinds = [isRecord(output) ? output.kind : undefined, job.outputs[0]?.kind]
  return REMOTE_OUTPUT_KINDS.find((kind) => kinds.includes(kind)) ?? 'video'
}

/**
 * What the job ran with, for the block's metadata output. A saved run keeps it
 * and Artifacts shows it (`lib/artifacts/run-media.ts`). The flow does not, so
 * a restored flow with a random seed stays random.
 */
export function recordOfJob(job: JobSnapshot): Record<string, unknown> {
  const request = job.request ?? {}
  const inputs = isRecord(request.inputs) ? Object.values(request.inputs) : []
  // One input at most is text; every other one is a file or a list of files.
  const prompt = inputs.find((v) => typeof v === 'string' && !v.startsWith('/outputs/'))
  return {
    job_id: job.job_id,
    workflow_id: job.model,
    workflow_title: typeof request.workflow_title === 'string' ? request.workflow_title : job.model,
    workflow_version: typeof request.workflow_version === 'number' ? request.workflow_version : null,
    prompt: prompt ?? '',
    settings: isRecord(request.settings) ? request.settings : {},
    loras: Array.isArray(request.loras) ? request.loras : [],
  }
}

const LORA_FIELD = /^loras\.(0|[1-9]\d*)\.(name|strength)$/

/** A row's field in `splitIssues`. */
export const loraField = (rowId: string, part: 'name' | 'strength') => `loras.${rowId}.${part}`

/** An issue's field by what the block shows: a LoRA's by its row, since rows move. Null when it shows none. */
function shownField(workflow: RemoteWorkflow, field: string, sent: readonly LoraRow[]): string | null {
  if (workflow.loras) {
    if (field === 'loras') return field
    const [, index, part] = LORA_FIELD.exec(field) ?? []
    const row = index === undefined ? undefined : sent[Number(index)]
    if (row) return loraField(row.id, part as 'name' | 'strength')
  }
  const known = workflow.inputs.some((i) => field === `inputs.${i.name}`)
    || workflow.controls.some((c) => field === `settings.${c.name}`)
  return known ? field : null
}

/** Issues next to a field the block shows, and the messages of all the others. `sent`: the rows the request had. */
export function splitIssues(
  workflow: RemoteWorkflow,
  issues: readonly RunIssue[],
  sent: readonly LoraRow[],
): { fields: Record<string, string>; rest: string[] } {
  const fields: Record<string, string> = {}
  const rest: string[] = []
  for (const { field, message } of issues) {
    const shown = shownField(workflow, field, sent)
    if (shown !== null && !Object.hasOwn(fields, shown)) fields[shown] = message
    else rest.push(message)
  }
  return { fields, rest }
}

/**
 * What a check before a run found, worded like `runBlockers`: to follow the
 * block's name, without a full stop, because the run's message adds one.
 */
export function checkProblems(err: RemoteComfyuiError): string[] {
  const issues: RunIssue[] = err.issues.length > 0 ? err.issues : [{ field: '', message: err.message }]
  return issues.map(({ field, message }) => {
    const text = message.replace(/\.$/, '')
    if (field.startsWith('settings.')) return `has a setting to fix: ${text}`
    if (field === 'loras' || field.startsWith('loras.')) return `has a LoRA to fix: ${text}`
    return `can't run: ${text}`
  })
}
