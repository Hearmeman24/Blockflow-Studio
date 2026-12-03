'use client'

/**
 * The sheet run of one character, as the box sees it.
 *
 * The run itself lives in `sheet-runs.ts`, outside this component, because a
 * paid sheet outlives the box that started it: switching characters, leaving the
 * page or reloading must not drop the job or store its image twice. So this hook
 * only reads that record (`useSyncExternalStore`), takes up a job that is still
 * running, and hands the box the three things it can ask for.
 *
 * Nothing here is a second generation path: the work is the shared runner
 * (`@/lib/byok/run-generation`), and the finished image becomes one more of the
 * character's own image references, marked as its sheet.
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import type { GenerationRequest } from '@/lib/byok/types'
import type { CharactersState } from './use-characters'
import {
  dismissSheetRun,
  followSheetRun,
  lastSheetRequest,
  retrySheetRun,
  sheetRunSnapshot,
  startSheetRun,
  stopSheetRun,
  subscribeSheetRun,
  IDLE_SHEET_RUN,
  type SheetRunHooks,
} from './sheet-runs'
import type { SheetRun } from './sheet-state'

export interface CharacterSheetHandle {
  run: SheetRun
  /** Send a sheet request the modal built. */
  generate: (request: GenerationRequest) => void
  /** Retry what the last failure said: send again, or store the finished image again. */
  retry: () => void
  /** Stop following the run, and cancel the job. */
  stop: () => void
  /** Close the failure message. */
  dismiss: () => void
  /** The last request, so Replace can open the modal with it. */
  lastRequest: () => GenerationRequest | null
}

type Actions = Pick<CharactersState, 'uploadMedia' | 'update'>

export function useCharacterSheet(characterId: string, characterName: string, actions: Actions): CharacterSheetHandle {
  // The run reads the screen's calls when its work runs, so it always uses the
  // character hooks of whoever is on screen - and never a render-time value.
  const actionsRef = useRef(actions)
  useEffect(() => {
    actionsRef.current = actions
  }, [actions])

  const nameRef = useRef(characterName)
  useEffect(() => {
    nameRef.current = characterName
  }, [characterName])

  const hooks = useMemo<SheetRunHooks>(
    () => ({
      actions: () => actionsRef.current,
      characterName: () => nameRef.current,
      // The two character calls refresh the character, so the sheet appears on
      // its own; this only says so out loud.
      onStored: () => toast.success('Sheet added to this character.'),
    }),
    [],
  )

  const subscribe = useMemo(() => subscribeSheetRun(characterId), [characterId])
  const getSnapshot = useMemo(() => () => sheetRunSnapshot(characterId), [characterId])
  const run = useSyncExternalStore(subscribe, getSnapshot, () => IDLE_SHEET_RUN)

  // Take up a sheet job that is still running - after a reload, or after the user
  // left for another character and came back. Idempotent per character, and it
  // never sends a job again.
  useEffect(() => {
    followSheetRun(characterId, hooks)
  }, [characterId, hooks])

  return useMemo(
    () => ({
      run,
      generate: (request) => startSheetRun(characterId, hooks, request),
      retry: () => retrySheetRun(characterId, hooks),
      stop: () => stopSheetRun(characterId),
      dismiss: () => dismissSheetRun(characterId),
      lastRequest: () => lastSheetRequest(characterId),
    }),
    [characterId, hooks, run],
  )
}
