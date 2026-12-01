'use client'

/**
 * Checks a block makes when Run is clicked, before any block runs, such as
 * asking a pod whether it has the models a workflow needs. Blocks register
 * them here; `runPipeline` runs those of the blocks it is about to run, all at
 * once, and refuses to start while one returns a message. Run blockers
 * (`run-blockers.ts`) are the instant counterpart. Keyed by block id (ids are
 * unique across tabs).
 */
import { useEffect } from 'react'
import type { FoundRunBlocker } from './run-blockers'

/** Resolves to what blocks the run, worded like run blocker messages; `[]` means ready. */
export type RunPreflight = (signal: AbortSignal) => Promise<string[]>

const preflights = new Map<string, RunPreflight>()

export function getRunPreflight(blockId: string): RunPreflight | undefined {
  return preflights.get(blockId)
}

/** A check that fails blocks the run with this, never the error's own text (it could hold an address). */
const COULD_NOT_CHECK = 'could not be checked'

export interface PlannedPreflight {
  blockId: string
  label: string
  check: RunPreflight
}

/**
 * Run the checks, all at once, and return every block that refuses once they
 * have all ended. An abort ends it at once with null, even if a check ignores
 * its signal; what a check answers after that is dropped.
 */
export async function runPreflights(
  planned: readonly PlannedPreflight[],
  signal: AbortSignal,
): Promise<FoundRunBlocker[] | null> {
  const aborted = new Promise<null>((resolve) => {
    signal.addEventListener('abort', () => resolve(null), { once: true })
  })
  const all = Promise.all(planned.map(async ({ blockId, label, check }) => {
    try {
      // Spread, so an answer that is not a list blocks the run too.
      return { blockId, label, messages: [...await check(signal)] }
    } catch {
      return { blockId, label, messages: [COULD_NOT_CHECK] }
    }
  }))
  const results = await Promise.race([all, aborted])
  if (results === null || signal.aborted) return null
  return results.filter(({ messages }) => messages.length > 0)
}

/** Register a block's check while it is mounted; a run calls the latest one. `null` registers none. */
export function useRunPreflight(blockId: string, check: RunPreflight | null): void {
  useEffect(() => {
    if (!check) return
    preflights.set(blockId, check)
    return () => {
      if (preflights.get(blockId) === check) preflights.delete(blockId)
    }
  }, [blockId, check])
}
