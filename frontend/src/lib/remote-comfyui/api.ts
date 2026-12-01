import { REMOTE_CONNECTION_STATUSES, REMOTE_READINESS_STATUSES } from '@/lib/status'
import {
  REMOTE_INPUT_KINDS,
  REMOTE_OUTPUT_KINDS,
  type MissingItem,
  type Readiness,
  type RemoteConnection,
  type RemoteControl,
  type RemoteInput,
  type RemoteWorkflow,
  type SkippedWorkflow,
  type WorkflowList,
} from './types'

const BASE = '/api/remote-comfyui'
export const CONNECTION_URL = `${BASE}/connection`

export class RemoteComfyuiError extends Error {
  constructor(message: string, readonly kind: string) {
    super(message)
    this.name = 'RemoteComfyuiError'
  }
}

type Fields = Record<string, unknown>

const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string'
const isTextOrNull = (v: unknown): v is string | null => v === null || isText(v)
const isWhole = (v: unknown): v is number => Number.isSafeInteger(v)
const oneOf = (list: readonly string[], v: unknown) => isText(v) && list.includes(v)
const listOf = <T>(v: unknown, is: (item: unknown) => item is T): v is T[] => Array.isArray(v) && v.every(is)

function isConnection(v: unknown): v is RemoteConnection {
  return isObject(v) && oneOf(REMOTE_CONNECTION_STATUSES, v.status) && typeof v.configured === 'boolean' && isTextOrNull(v.label)
}

function isInput(v: unknown): v is RemoteInput {
  return isObject(v) && isText(v.name) && oneOf(REMOTE_INPUT_KINDS, v.kind) && typeof v.required === 'boolean'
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

function isWorkflow(v: unknown): v is RemoteWorkflow {
  return isObject(v) && isText(v.id) && isText(v.title) && isWhole(v.version) && oneOf(REMOTE_OUTPUT_KINDS, v.output_kind)
    && listOf(v.inputs, isInput) && listOf(v.controls, isControl)
}

function isSkipped(v: unknown): v is SkippedWorkflow {
  return isObject(v) && isText(v.path) && isText(v.reason)
}

function isMissing(v: unknown): v is MissingItem {
  return isObject(v) && oneOf(['node', 'model', 'option'], v.kind) && isText(v.name) && isTextOrNull(v.where)
}

function isReadiness(v: unknown): v is Readiness {
  return isObject(v) && isText(v.workflow_id) && oneOf(REMOTE_READINESS_STATUSES, v.status)
    && listOf(v.missing, isMissing) && isTextOrNull(v.message)
}

function unexpected(): RemoteComfyuiError {
  return new RemoteComfyuiError('BlockFlow returned an unexpected answer.', 'malformed_response')
}

async function request(url: string, init?: RequestInit): Promise<Fields> {
  const res = await fetch(url, init)
  const body: unknown = await res.json().catch(() => null)
  if (isObject(body) && body.ok === true && res.ok) return body
  if (isObject(body) && isText(body.error)) {
    throw new RemoteComfyuiError(body.error, isText(body.kind) ? body.kind : 'unknown')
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
  const { workflows, skipped } = await request(`${BASE}/workflows`, { signal })
  if (!listOf(workflows, isWorkflow) || !listOf(skipped, isSkipped)) throw unexpected()
  return { workflows, skipped }
}

export async function fetchReadiness(workflowId: string, signal?: AbortSignal): Promise<Readiness> {
  const { readiness } = await request(`${BASE}/workflows/${encodeURIComponent(workflowId)}/readiness`, { signal })
  if (!isReadiness(readiness) || readiness.workflow_id !== workflowId) throw unexpected()
  return readiness
}
