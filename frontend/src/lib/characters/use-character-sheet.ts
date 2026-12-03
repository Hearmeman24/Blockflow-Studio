'use client'

/**
 * The one run that makes a character's sheet, driven by the shared generation
 * runner (`@/lib/byok/run-generation`: validate, submit, poll, and rejoin the
 * job after a reload). Nothing here is a second generation path: this hook
 * starts that run, then stores its image as one of the character's references
 * and marks it as the sheet.
 *
 * It keeps no sheet of its own: the sheet lives on the character, so the panel
 * reads it from there and every other open view sees the same one.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { isAbortError } from '@/lib/abort'
import { probeMedia } from '@/lib/byok/probe-media'
import { abortPoll } from '@/lib/pipeline/job-poller'
import {
  cancelResumedGeneration,
  jobOutcome,
  resumeGeneration,
  runGeneration,
  type GenerationOutputValue,
  type RunUpdate,
} from '@/lib/byok/run-generation'
import type { GenerationRequest } from '@/lib/byok/types'
import { errorMessage } from '@/lib/resource'
import type { JobSnapshot } from '@/lib/types'
import type { CharactersState } from './use-characters'
import { sheetFileName } from './sheet'
import { nextSheetRun, type SheetEvent, type SheetRun } from './sheet-state'

/** The pending-job key of a character's sheet run: no pipeline block can have it. */
export function sheetBlockId(characterId: string): string {
  return `character_sheet_${characterId}`
}

/** The finished image's `/outputs/...` path, whatever the job returned. */
export function firstOutputLocal(value: GenerationOutputValue): string | null {
  const first = Array.isArray(value) ? value[0] : value
  return first?.local || null
}

/** The finished sheet, read back so it can be uploaded as a character file. */
async function sheetFile(output: string, model: string | undefined): Promise<File> {
  const res = await fetch(output)
  if (!res.ok) throw new Error(`The finished sheet could not be read (HTTP ${res.status}).`)
  const blob = await res.blob()
  if (!blob.size) throw new Error('The finished sheet was empty.')
  return new File([blob], sheetFileName(model ?? ''), { type: blob.type || 'image/png' })
}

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

/**
 * One sheet run at a time for this character. A run found in the pending-job
 * store (the page was reloaded) is followed and its image stored when it ends,
 * exactly as one started here would be; leaving the page drops the poll but
 * never cancels a paid job.
 */
export function useCharacterSheet(characterId: string, actions: Actions): CharacterSheetHandle {
  const blockId = sheetBlockId(characterId)
  const [run, setRun] = useState<SheetRun>({ kind: 'idle' })
  const controller = useRef<AbortController | null>(null)
  const last = useRef<GenerationRequest | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const send = useCallback((event: SheetEvent) => {
    setRun((prev) => nextSheetRun(prev, event))
  }, [])
  const fail = useCallback(
    (error: string) => {
      if (mounted.current) send({ type: 'failed', error, retry: 'generate' })
    },
    [send],
  )

  const store = useCallback(
    async (output: string, model?: string) => {
      send({ type: 'generated', output })
      try {
        const file = await sheetFile(output, model)
        const meta = await probeMedia(file, 'image')
        const { media } = await actions.uploadMedia(characterId, file, 'image', meta)
        await actions.update(characterId, { sheet_id: media.id })
        if (mounted.current) send({ type: 'stored' })
        toast.success('Sheet added to this character.')
      } catch (err) {
        if (mounted.current) {
          send({ type: 'failed', error: `The sheet was made but could not be saved: ${errorMessage(err)}`, retry: 'save' })
        }
      }
    },
    [actions, characterId, send],
  )

  /** How a job ended: store its image, or say why there is none. */
  const settle = useCallback(
    (job: JobSnapshot) => {
      const outcome = jobOutcome(job, 'image')
      if (outcome.kind === 'output') {
        const local = firstOutputLocal(outcome.value)
        if (local) void store(local, job.model)
        else fail('The job finished without an image.')
        return
      }
      fail(outcome.error)
    },
    [fail, store],
  )
  const dropped = useCallback(
    (err: unknown) => {
      if (!mounted.current) return
      if (isAbortError(err)) send({ type: 'stopped' })
      else fail(errorMessage(err))
    },
    [fail, send],
  )
  const onUpdate = useCallback(
    (update: RunUpdate) => {
      if (!mounted.current) return
      send({
        type: 'progress',
        ...(update.jobId ? { jobId: update.jobId } : {}),
        progress: update.progress ?? null,
        message: update.message ?? null,
      })
    },
    [send],
  )

  // Work that finishes later (a poll's answer, a click on Retry) has to use the
  // current character and actions, not the ones from the render that started it.
  const latest = useRef({ run, store, settle, dropped, onUpdate })
  useEffect(() => {
    latest.current = { run, store, settle, dropped, onUpdate }
  })

  const generate = useCallback(
    (request: GenerationRequest) => {
      last.current = request
      const own = new AbortController()
      controller.current = own
      send({ type: 'started' })
      runGeneration({
        blockId,
        request,
        signal: own.signal,
        source: 'character_sheet',
        onUpdate: (update) => latest.current.onUpdate(update),
      })
        .then((job) => {
          if (!own.signal.aborted) latest.current.settle(job)
        })
        .catch((err) => {
          if (!mounted.current) return
          if (own.signal.aborted) send({ type: 'stopped' })
          else latest.current.dropped(err)
        })
        .finally(() => {
          if (controller.current === own) controller.current = null
        })
    },
    [blockId, send],
  )

  // Rejoin a sheet job that outlived a reload: following it is not a new run.
  const followed = useRef<string | null>(null)
  useEffect(() => {
    if (followed.current === blockId) return
    followed.current = blockId
    const resumed = resumeGeneration({ blockId, onUpdate: (update) => latest.current.onUpdate(update) })
    if (!resumed) return () => undefined
    send({ type: 'resumed', jobId: resumed.jobId })
    resumed.promise.then((job) => latest.current.settle(job)).catch((err) => latest.current.dropped(err))
    return () => {
      abortPoll(blockId)
    }
  }, [blockId, send])

  const retry = useCallback(() => {
    const current = latest.current.run
    if (current.kind === 'failed' && current.retry === 'save' && current.output) {
      void latest.current.store(current.output, last.current?.model)
      return
    }
    if (last.current) generate(last.current)
  }, [generate])

  const stop = useCallback(() => {
    const current = latest.current.run
    if (controller.current) controller.current.abort()
    else if (current.kind === 'running' && current.jobId) cancelResumedGeneration(blockId, current.jobId)
    send({ type: 'stopped' })
  }, [blockId, send])

  const dismiss = useCallback(() => send({ type: 'dismissed' }), [send])

  return { run, generate, retry, stop, dismiss, lastRequest: () => last.current }
}
