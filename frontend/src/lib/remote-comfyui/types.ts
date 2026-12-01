/** The shapes `/api/remote-comfyui` answers with (`backend/remote_comfyui/routes.py`). */
import type { RemoteConnectionStatus, RemoteReadinessStatus } from '@/lib/status'

export interface RemoteConnection {
  status: RemoteConnectionStatus
  configured: boolean
  /** Masked: the pod's address itself never reaches the frontend. */
  label: string | null
}

export const REMOTE_INPUT_KINDS = ['text', 'image', 'video', 'audio'] as const
export type RemoteInputKind = (typeof REMOTE_INPUT_KINDS)[number]

export const REMOTE_OUTPUT_KINDS = ['image', 'video'] as const
export type RemoteOutputKind = (typeof REMOTE_OUTPUT_KINDS)[number]

export interface RemoteInput {
  name: string
  kind: RemoteInputKind
  required: boolean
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

export interface RemoteWorkflow {
  id: string
  version: number
  title: string
  inputs: RemoteInput[]
  controls: RemoteControl[]
  output_kind: RemoteOutputKind
}

export interface SkippedWorkflow {
  path: string
  reason: string
}

export interface WorkflowList {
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
  status: RemoteReadinessStatus
  missing: MissingItem[]
  message: string | null
}
