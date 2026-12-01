'use client'

import { useEffect, useRef, useState } from 'react'
import { restoreLoras, type LoraRow } from '@/lib/remote-comfyui/loras'
import { notifySessionKey } from '@/lib/use-session-state'

const NO_ROWS: LoraRow[] = []

function load(key: string): Record<string, LoraRow[]> {
  try {
    return restoreLoras(JSON.parse(sessionStorage.getItem(key) ?? '{}'))
  } catch {
    return {}
  }
}

/**
 * The block's LoRA rows, by workflow. Like `useSessionState`, but the rows'
 * ids are not saved, and nothing is written until the user changes a row.
 */
export function useLoraRows(blockId: string, workflowId: string | null) {
  const key = `block_${blockId}_loras`
  const [all, setAll] = useState(() => load(key))
  const written = useRef(all)
  useEffect(() => {
    if (written.current === all) return
    written.current = all
    try {
      sessionStorage.setItem(key, JSON.stringify(Object.fromEntries(
        Object.entries(all).map(([id, rows]) => [id, rows.map(({ name, strength }) => ({ name, strength }))]),
      )))
    } catch {
      // quota exceeded or unavailable: ignore, as useSessionState does
    }
    notifySessionKey(key)
  }, [key, all])

  const rowsOf = (from: Record<string, LoraRow[]>) => (
    workflowId !== null && Object.hasOwn(from, workflowId) ? from[workflowId] : NO_ROWS
  )
  const update = (change: (rows: LoraRow[]) => LoraRow[]) => {
    if (workflowId !== null) setAll((prev) => ({ ...prev, [workflowId]: change(rowsOf(prev)) }))
  }
  return { rows: rowsOf(all), update }
}
