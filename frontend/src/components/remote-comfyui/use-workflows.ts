'use client'

/**
 * The pod's workflow list and the chosen workflow's readiness, kept in step.
 *
 * - An answer from another pod than `podKey` is never shown. The connection is
 *   read again; when it did change, the owner's React key resets all of this.
 * - A list that could not be read completely never replaces one on screen.
 * - Readiness belongs to one workflow and one round: a refresh or a new check
 *   starts another round, so an older result is never shown as the current one.
 * - A check that finds another version of the workflow than the one listed
 *   refreshes the list once and checks once more. It is one function, not
 *   effects that trigger each other, so it cannot loop.
 */
import { useCallback, useRef, useState } from 'react'
import { useMutation } from '@/lib/mutation'
import { fetchReadiness, fetchWorkflows } from '@/lib/remote-comfyui/api'
import type { KnownLoras } from '@/lib/remote-comfyui/loras'
import type { Readiness, WorkflowList } from '@/lib/remote-comfyui/types'
import { errorMessage, useResource, type Resource } from '@/lib/resource'

export const POD_CHANGED = 'The connected pod changed. Try again.'
export const INCOMPLETE_LIST = 'Not every workflow on the pod could be read. '
  + 'Check any skipped files in the warning above, then try again.'
export const KEEPS_CHANGING = 'This workflow keeps changing on the pod, so its settings here may be out of date. Try again.'

const LOADING = { kind: 'loading' } as const

interface Options {
  podKey: string
  workflowId: string | null
  /** Read the connection again. */
  reread: () => Promise<void>
}

export function useWorkflows({ podKey, workflowId, reread }: Options) {
  // The list on screen, for requests that outlive the render that sent them.
  const shown = useRef<WorkflowList | null>(null)

  const fromThisPod = async <T extends { pod: string }>(answer: T): Promise<T> => {
    if (answer.pod === podKey) return answer
    await reread()
    throw new Error(POD_CHANGED)
  }

  const { resource: list, retry, refresh } = useResource(async (signal) => {
    const next = await fromThisPod(await fetchWorkflows(signal))
    if (next.incomplete && shown.current) throw new Error(INCOMPLETE_LIST)
    if (!signal.aborted) shown.current = next
    return next
  }, [])

  const [round, setRound] = useState(0)
  const recheck = useCallback(() => setRound((n) => n + 1), [])
  const refreshing = useMutation(async () => {
    await refresh()
    recheck()
  })

  const complete = list.kind === 'ready' && !list.data.incomplete
  const checkKey = `${round}\n${workflowId}`

  const isOutdated = ({ workflow_id, digest }: Readiness) => {
    const listed = shown.current?.workflows.find((w) => w.id === workflow_id)?.digest ?? null
    return digest !== null && digest !== listed
  }
  const checkWorkflow = async (id: string, signal: AbortSignal): Promise<Readiness> => {
    const first = await fromThisPod(await fetchReadiness(id, signal))
    if (!isOutdated(first)) return first
    signal.throwIfAborted()
    await refresh()
    signal.throwIfAborted()
    const second = await fromThisPod(await fetchReadiness(id, signal))
    if (isOutdated(second)) throw new Error(KEEPS_CHANGING)
    return second
  }

  const { resource: check } = useResource<{ key: string; result: Resource<Readiness> }>(async (signal) => {
    try {
      return { key: checkKey, result: { kind: 'ready', data: await checkWorkflow(workflowId ?? '', signal) } }
    } catch (err) {
      if (signal.aborted) throw err
      return { key: checkKey, result: { kind: 'error', message: errorMessage(err) } }
    }
  }, [checkKey], { enabled: complete && workflowId !== null && refreshing.state.kind === 'idle' })

  // What a refused run said, until the next round.
  const [reported, setReported] = useState<{ key: string; data: Readiness } | null>(null)
  /** Show readiness another request returned for `key`, the round it was sent in. */
  const report = (key: string, readiness: Readiness) => {
    if (readiness.pod !== podKey) void reread()
    else if (isOutdated(readiness)) recheck()
    else setReported({ key, data: readiness })
  }

  let readiness: Resource<Readiness> = LOADING
  if (refreshing.state.kind === 'idle') {
    if (reported?.key === checkKey) readiness = { kind: 'ready', data: reported.data }
    else if (check.kind === 'ready' && check.data.key === checkKey) readiness = check.data.result
  }

  // Kept while the next check runs and when it fails, so they can still be chosen.
  const [lastNamed, setLastNamed] = useState<Readiness | null>(null)
  const named = readiness.kind === 'ready' && readiness.data.loras ? readiness.data : lastNamed
  if (named !== lastNamed) setLastNamed(named)
  const loras: KnownLoras | null = named?.loras && named.workflow_id === workflowId
    ? { names: named.loras, truncated: named.loras_truncated }
    : null

  return {
    list,
    /** The LoRAs found by this workflow's last check that could read them. */
    loras,
    /** The list's refresh: pending keeps everything on screen, an error is shown once. */
    refreshState: refreshing.state,
    /** Read the list again: quietly when one is on screen. */
    refresh: list.kind === 'ready' ? () => void refreshing.run() : retry,
    readiness,
    /** Whether there is a readiness to show: not without a current, complete list and a workflow. */
    showReadiness: complete && workflowId !== null && refreshing.state.kind !== 'error',
    recheck,
    checkKey,
    report,
  }
}
