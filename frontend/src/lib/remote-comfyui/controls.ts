/**
 * A workflow's settings in the block. A draft is what the user chose or typed
 * and is kept as it is; `readControl` says whether it is inside the
 * workflow's limits and never changes it. The backend checks again
 * (`backend/remote_comfyui/validation.py`) and is the authority.
 */
import type { IntegerControl, RemoteControl, SeedControl } from './types'

/** Text for a select or an unfinished number; null for a random seed. */
export type ControlDraft = string | number | null
export type ControlDrafts = Record<string, ControlDraft>

/** The value to send (null: a random seed for each run), or why there is none. */
export type ControlValue = { ok: true; value: string | number | null } | { ok: false; message: string }

function readWhole(control: IntegerControl | SeedControl, draft: ControlDraft): ControlValue {
  if (typeof draft === 'number' && Number.isSafeInteger(draft) && draft >= control.min && draft <= control.max) {
    return { ok: true, value: draft }
  }
  return { ok: false, message: `${control.label} must be a whole number from ${control.min} to ${control.max}.` }
}

/** `draft` is undefined until the user changes the control. */
export function readControl(control: RemoteControl, draft: ControlDraft | undefined): ControlValue {
  switch (control.type) {
    case 'select': {
      const value = draft === undefined ? control.default : draft
      return typeof value === 'string' && control.options.includes(value)
        ? { ok: true, value }
        : { ok: false, message: `${control.label} must be one of the listed options.` }
    }
    case 'integer':
      return readWhole(control, draft === undefined ? control.default : draft)
    case 'seed':
      return draft === undefined || draft === null ? { ok: true, value: null } : readWhole(control, draft)
    default: {
      const unknown: never = control
      return unknown
    }
  }
}

/** Typed text as a draft: a number only when it is exactly that whole number. */
export function toDraft(text: string): ControlDraft {
  const value = Number(text)
  return Number.isSafeInteger(value) && String(value) === text ? value : text
}

/** A first fixed seed, when the user turns random seeds off. */
export function randomSeed({ min, max }: SeedControl, random: () => number = Math.random): number {
  return Math.min(max, min + Math.floor(random() * (max - min + 1)))
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** One workflow's drafts from the saved `settings` (a map by workflow id). */
export function workflowSettings(settings: unknown, workflowId: string): ControlDrafts {
  if (!isRecord(settings) || !Object.hasOwn(settings, workflowId)) return {}
  const drafts = settings[workflowId]
  return isRecord(drafts) ? (drafts as ControlDrafts) : {}
}

export function controlDraft(drafts: ControlDrafts, name: string): ControlDraft | undefined {
  return Object.hasOwn(drafts, name) ? drafts[name] : undefined
}
