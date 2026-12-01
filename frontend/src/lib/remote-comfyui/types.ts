/** The shapes `/api/remote-comfyui` answers with (`backend/remote_comfyui/routes.py`). */
import type { RemoteConnectionStatus, RemoteReadinessStatus } from '@/lib/status'

export interface RemoteConnection {
  status: RemoteConnectionStatus
  configured: boolean
  /** Masked: the pod's address itself never reaches the frontend. */
  label: string | null
  /** Changes exactly when the pod's address does. Null unless configured. */
  key: string | null
}

export const REMOTE_INPUT_KINDS = ['text', 'image', 'video', 'audio'] as const
export type RemoteInputKind = (typeof REMOTE_INPUT_KINDS)[number]

export const REMOTE_OUTPUT_KINDS = ['image', 'video'] as const
export type RemoteOutputKind = (typeof REMOTE_OUTPUT_KINDS)[number]

export interface RemoteInput {
  name: string
  kind: RemoteInputKind
  /** How many it takes: 0 to 1 is optional, 1 to 1 is exactly one, 0 to 9 is up to nine files. */
  min: number
  max: number
  /** How a prompt names a file, such as "<Picture {n}>": `{n}` is its number in its kind. Null when it has no name. */
  mention?: string | null
}

export interface SelectControl {
  name: string
  type: 'select'
  label: string
  options: string[]
  default: string
}

export interface IntegerControl {
  name: string
  type: 'integer'
  label: string
  unit: string | null
  min: number
  max: number
  default: number
}

export interface SeedControl {
  name: string
  type: 'seed'
  label: string
  min: number
  max: number
}

export type RemoteControl = SelectControl | IntegerControl | SeedControl

/** The limits of a workflow's LoRA list. `min` and `max_strength` are for the strength, `max` for the number of LoRAs. */
export interface RemoteLoras {
  max: number
  min: number
  max_strength: number
  step: number
  default: number
}

export interface RunLora {
  name: string
  strength: number
}

export interface RemoteWorkflow {
  id: string
  version: number
  title: string
  inputs: RemoteInput[]
  controls: RemoteControl[]
  /** How many files it needs in all, of any kind. */
  min_files: number
  output_kind: RemoteOutputKind
  /** Null when the user can't add LoRAs to it. */
  loras: RemoteLoras | null
  /** Changes when anything in the labelled workflow does. */
  digest: string
}

export interface SkippedWorkflow {
  path: string
  reason: string
}

export interface WorkflowList {
  /** The `key` of the connection it was read from. */
  pod: string
  /** A workflow may be missing: something on the pod could not be read. */
  incomplete: boolean
  workflows: RemoteWorkflow[]
  skipped: SkippedWorkflow[]
}

export interface MissingItem {
  kind: 'node' | 'model' | 'option'
  name: string
  /** A model's folder, or the label of an option's control. */
  where: string | null
}

export interface Readiness {
  workflow_id: string
  /** The `key` of the connection it was checked on. */
  pod: string
  /** Of the workflow that was checked; null when it was not found. */
  digest: string | null
  status: RemoteReadinessStatus
  missing: MissingItem[]
  message: string | null
  /** The exact names on the pod. Null when the workflow takes none or they could not be read. */
  loras: string[] | null
  /** There are more LoRAs than `loras` lists. */
  loras_truncated: boolean
}

/**
 * One problem with a run request. `field` is "inputs.<name>", "settings.<name>",
 * "loras", "loras.<index>.name", "loras.<index>.strength" or something else.
 */
export interface RunIssue {
  field: string
  message: string
}

export interface RemoteRunRequest {
  workflow_id: string
  /** The pod and the workflow the user was looking at: the backend refuses anything else. */
  pod: string
  digest: string
  /** A text or a file, or a list of files for an input that takes more than one. */
  inputs: Record<string, string | string[]>
  /** A null seed is a random one, drawn by the backend. */
  settings: Record<string, string | number | null>
  /** In the order they are applied. */
  loras: RunLora[]
}

/** What the check before a run sends. `POST /runs` itself refuses `pending_inputs`. */
export interface RemoteRunCheck extends RemoteRunRequest {
  /** Inputs that get their value from an earlier block in this run. They have none in `inputs`. */
  pending_inputs: string[]
}
