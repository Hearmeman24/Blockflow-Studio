import { REMOTE_CONNECTION_STATUSES, REMOTE_READINESS_STATUSES } from '@/lib/status'
import type { JobSnapshot } from '@/lib/types'
import {
  REMOTE_INPUT_KINDS,
  REMOTE_OUTPUT_KINDS,
  type MissingItem,
  type Readiness,
  type RemoteConnection,
  type RemoteControl,
  type RemoteInput,
  type RemoteLoras,
  type RemoteRunCheck,
  type RemoteRunRequest,
  type RemoteWorkflow,
  type RunIssue,
  type SkippedWorkflow,
  type WorkflowList,
} from './types'

const BASE = '/api/remote-comfyui'
export const CONNECTION_URL = `${BASE}/connection`

export class RemoteComfyuiError extends Error {
  readonly issues: RunIssue[]
  /** With kind `not_ready`. */
  readonly readiness: Readiness | null
  constructor(
    message: string,
    readonly kind: string,
    details: { issues?: RunIssue[]; readiness?: Readiness | null } = {},
  ) {
    super(message)
    this.name = 'RemoteComfyuiError'
    this.issues = details.issues ?? []
    this.readiness = details.readiness ?? null
  }
}

type Fields = Record<string, unknown>

const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string'
const isTextOrNull = (v: unknown): v is string | null => v === null || isText(v)
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isWhole = (v: unknown): v is number => Number.isSafeInteger(v)
const oneOf = (list: readonly string[], v: unknown) => isText(v) && list.includes(v)
const listOf = <T>(v: unknown, is: (item: unknown) => item is T): v is T[] => Array.isArray(v) && v.every(is)

function isConnection(v: unknown): v is RemoteConnection {
  return isObject(v) && oneOf(REMOTE_CONNECTION_STATUSES, v.status) && typeof v.configured === 'boolean' && isTextOrNull(v.label)
    && (v.configured ? isText(v.key) && v.key !== '' : v.key === null)
}

function isInput(v: unknown): v is RemoteInput {
  return isObject(v) && isText(v.name) && oneOf(REMOTE_INPUT_KINDS, v.kind)
    && isWhole(v.min) && isWhole(v.max) && (v.mention === undefined || isTextOrNull(v.mention))
}

function isControl(v: unknown): v is RemoteControl {
  if (!isObject(v) || !isText(v.name) || !isText(v.label)) return false
  switch (v.type) {
    case 'select': return listOf(v.options, isText) && isText(v.default)
    case 'integer': return isWhole(v.min) && isWhole(v.max) && isWhole(v.default) && isTextOrNull(v.unit)
    case 'seed': return isWhole(v.min) && isWhole(v.max)
    default: return false
  }
}

function isLoras(v: unknown): v is RemoteLoras {
  return isObject(v) && isWhole(v.max) && [v.min, v.max_strength, v.step, v.default].every(isNumber)
}

function isWorkflow(v: unknown): v is RemoteWorkflow {
  return isObject(v) && isText(v.id) && isText(v.title) && isWhole(v.version) && oneOf(REMOTE_OUTPUT_KINDS, v.output_kind)
    && isText(v.digest) && isWhole(v.min_files) && listOf(v.inputs, isInput) && listOf(v.controls, isControl) && (v.loras === null || isLoras(v.loras))
}

function isSkipped(v: unknown): v is SkippedWorkflow {
  return isObject(v) && isText(v.path) && isText(v.reason)
}

function isMissing(v: unknown): v is MissingItem {
  return isObject(v) && oneOf(['node', 'model', 'option'], v.kind) && isText(v.name) && isTextOrNull(v.where)
}

function isReadiness(v: unknown): v is Readiness {
  return isObject(v) && isText(v.workflow_id) && oneOf(REMOTE_READINESS_STATUSES, v.status)
    && isText(v.pod) && isTextOrNull(v.digest) && listOf(v.missing, isMissing) && isTextOrNull(v.message)
    && (v.loras === null || listOf(v.loras, isText)) && typeof v.loras_truncated === 'boolean'
}

function isIssue(v: unknown): v is RunIssue {
  return isObject(v) && isText(v.field) && isText(v.message)
}

function isJob(v: unknown): v is JobSnapshot {
  return isObject(v) && isText(v.job_id) && v.job_id !== '' && isText(v.status)
}

function unexpected(): RemoteComfyuiError {
  return new RemoteComfyuiError('BlockFlow returned an unexpected answer.', 'malformed_response')
}

async function request(url: string, init?: RequestInit): Promise<Fields> {
  const res = await fetch(url, init)
  const body: unknown = await res.json().catch(() => null)
  if (isObject(body) && body.ok === true && res.ok) return body
  if (isObject(body) && isText(body.error)) {
    throw new RemoteComfyuiError(body.error, isText(body.kind) ? body.kind : 'unknown', {
      issues: Array.isArray(body.issues) ? body.issues.filter(isIssue) : [],
      readiness: isReadiness(body.readiness) ? body.readiness : null,
    })
  }
  if (res.ok) throw unexpected()
  throw new RemoteComfyuiError(`BlockFlow's backend did not answer (HTTP ${res.status}). Make sure BlockFlow is running.`, 'network')
}

async function connectionRequest(init?: RequestInit): Promise<RemoteConnection> {
  const { connection } = await request(CONNECTION_URL, init)
  if (!isConnection(connection)) throw unexpected()
  return connection
}

export const fetchConnection = () => connectionRequest()

/** The address goes to the backend only; the caller never stores it. */
export const saveConnection = (url: string) => connectionRequest({
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ url }),
})

export const clearConnection = () => connectionRequest({ method: 'DELETE' })

export async function fetchWorkflows(signal?: AbortSignal): Promise<WorkflowList> {
  const { pod, incomplete, workflows, skipped } = await request(`${BASE}/workflows`, { signal })
  if (!isText(pod) || typeof incomplete !== 'boolean' || !listOf(workflows, isWorkflow) || !listOf(skipped, isSkipped)) {
    throw unexpected()
  }
  return { pod, incomplete, workflows, skipped }
}

export async function fetchReadiness(workflowId: string, signal?: AbortSignal): Promise<Readiness> {
  const { readiness } = await request(`${BASE}/workflows/${encodeURIComponent(workflowId)}/readiness`, { signal })
  if (!isReadiness(readiness) || readiness.workflow_id !== workflowId) throw unexpected()
  return readiness
}

// A bit longer than the 45 s the backend gives its own check of the pod.
const CHECK_TIMEOUT_MS = 60_000

/**
 * Ask whether a run would be accepted now; nothing starts. Gives the readiness
 * when it would, and rejects as `submitRun` does when it would not. A Stop
 * always rejects with an AbortError, whatever else happened.
 */
export async function validateRun(check: RemoteRunCheck, signal: AbortSignal): Promise<Readiness> {
  signal.throwIfAborted()
  const controller = new AbortController()
  const stop = () => controller.abort()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    stop()
  }, CHECK_TIMEOUT_MS)
  signal.addEventListener('abort', stop, { once: true })
  try {
    const { readiness } = await request(`${BASE}/runs/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check),
      signal: controller.signal,
    })
    signal.throwIfAborted()
    if (!isReadiness(readiness) || readiness.workflow_id !== check.workflow_id || readiness.status !== 'ready') throw unexpected()
    return readiness
  } catch (err) {
    signal.throwIfAborted()
    if (timedOut) throw new RemoteComfyuiError('The check took too long. Make sure the pod is running, then try again.', 'timeout')
    throw err
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
}

/**
 * Start a run. Never send it again after a lost reply: the backend matches
 * `client_request_id` only with a job that is still active. Use `findRun`.
 */
export async function submitRun(run: RemoteRunRequest & { client_request_id: string }): Promise<JobSnapshot> {
  const { job } = await request(`${BASE}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(run),
  })
  if (!isJob(job)) throw unexpected()
  return job
}

/** The recent pipeline jobs, whatever their status, newest first. */
export async function fetchPipelineJobs(signal?: AbortSignal): Promise<JobSnapshot[]> {
  const { jobs } = await request('/api/jobs?source=pipeline&limit=100', { signal })
  return Array.isArray(jobs) ? jobs.filter(isJob) : []
}
