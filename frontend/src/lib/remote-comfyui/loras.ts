/**
 * A workflow's LoRAs in the block: rows of a name and a strength draft.
 *
 * Names are compared exactly, never loosely: the ComfyUI node skips a name it
 * does not find without saying so. A draft is kept as typed; nothing is
 * clamped. The backend checks everything again and is the authority.
 */
import type { RemoteLoras, RunLora } from './types'

export interface LoraRow {
  /** Made here and never saved, so an edit, a removal or the same name twice can't mix rows up. */
  id: string
  name: string
  /** A number, or what was typed while it is not a plain one ("-", "0.50"). */
  strength: number | string
}

/** The most names one check lists (`MAX_SHOWN_LORAS` in `backend/remote_comfyui/readiness.py`). */
export const MAX_LISTED_LORAS = 2000

/** The LoRAs the last check found on the pod. */
export interface KnownLoras {
  names: readonly string[]
  /** There are more than these. */
  truncated: boolean
}

let lastId = 0

export function newLora(name: string, strength: number): LoraRow {
  lastId += 1
  return { id: `lora-${lastId}`, name, strength }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Saved rows by workflow id. Any name and draft is kept, so nothing the user chose disappears. */
export function restoreLoras(saved: unknown): Record<string, LoraRow[]> {
  if (!isRecord(saved)) return {}
  return Object.fromEntries(Object.entries(saved).map(([workflowId, rows]) => [
    workflowId,
    (Array.isArray(rows) ? rows : []).flatMap((row: unknown) => {
      if (!isRecord(row) || typeof row.name !== 'string') return []
      const { name, strength } = row
      return [{ ...newLora(name, 0), strength: typeof strength === 'number' || typeof strength === 'string' ? strength : '' }]
    }),
  ]))
}

// ---- Strength ----

/** Typed text as a draft: a number only when it is exactly that number. */
export function toStrengthDraft(text: string): number | string {
  const value = Number(text)
  return Number.isFinite(value) && String(value) === text ? value : text
}

const PLAIN_NUMBER = /^-?(\d+\.?\d*|\.\d+)$/

export function readStrength(
  { min, max_strength: max }: RemoteLoras,
  draft: number | string,
): { ok: true; value: number } | { ok: false; message: string } {
  const value = typeof draft === 'number' ? draft : PLAIN_NUMBER.test(draft) ? Number(draft) : NaN
  return Number.isFinite(value) && value >= min && value <= max
    ? { ok: true, value }
    : { ok: false, message: `Strength must be a number from ${min} to ${max}.` }
}

/** One step up or down from a valid value, up to the limit. Anything else is left as it is. */
export function stepStrength(limits: RemoteLoras, draft: number | string, direction: 1 | -1): number | string {
  const read = readStrength(limits, draft)
  if (!read.ok) return draft
  const next = Number((read.value + direction * limits.step).toFixed(6))
  return Math.min(limits.max_strength, Math.max(limits.min, next))
}

// ---- Checks and the request ----

export interface LoraRowErrors {
  name: string | null
  strength: string | null
}

export interface LoraErrors {
  /** In the order of the rows. */
  rows: LoraRowErrors[]
  list: string | null
}

/** What is wrong with each row and with the list. `known` is null until a check has read the names. */
export function loraErrors(rows: readonly LoraRow[], limits: RemoteLoras, known: KnownLoras | null): LoraErrors {
  const seen = new Set<string>()
  const available = known && !known.truncated ? new Set(known.names) : null
  return {
    rows: rows.map(({ name, strength }) => {
      const repeated = seen.has(name)
      seen.add(name)
      const read = readStrength(limits, strength)
      return {
        name: repeated
          ? 'This LoRA is already in the list.'
          : available && !available.has(name) ? 'This LoRA is not on the pod. Choose another one or remove it.' : null,
        strength: read.ok ? null : read.message,
      }
    }),
    list: rows.length > limits.max ? `This workflow takes at most ${limits.max} LoRAs. Remove some.` : null,
  }
}

export function loraRequest(rows: readonly LoraRow[], limits: RemoteLoras): RunLora[] {
  return rows.map(({ name, strength }) => {
    const read = readStrength(limits, strength)
    if (!read.ok) throw new Error(read.message)
    return { name, strength: read.value }
  })
}

// ---- Names ----

const END_LENGTH = 24

/**
 * A name in two parts. Only the start is shortened on screen: versions and
 * epochs, where similar names differ, are at the end.
 */
export function splitName(name: string): { start: string; end: string } {
  const chars = [...name]
  if (chars.length <= END_LENGTH) return { start: '', end: name }
  return { start: chars.slice(0, -END_LENGTH).join(''), end: chars.slice(-END_LENGTH).join('') }
}

/** Names that have every word of the query, in any order and case. */
export function searchLoras(names: readonly string[], query: string): readonly string[] {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return names
  return names.filter((name) => {
    const text = name.toLocaleLowerCase()
    return words.every((word) => text.includes(word))
  })
}
