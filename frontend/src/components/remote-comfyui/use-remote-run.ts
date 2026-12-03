'use client'

/**
 * The run a Remote ComfyUI block shows. It belongs to the block, not to the
 * connection: a job keeps its own pod, so a new connection changes nothing
 * here. The run's states are the generation blocks' (`generation-run-state.ts`);
 * `RunLink` (`lib/remote-comfyui/run.ts`) says who follows it.
 *
 * After a reload the block rejoins its job, or finds it by the request id when
 * the submit had not been answered. It never submits again.
 */
import { useEffect, useReducer, useRef, useState } from 'react'
import { cancelJob } from '@/lib/byok/api'
import {
  EXECUTION_STATUS_BY_RUN,
  IDLE_RUN,
  isAbortError,
  isActiveRun,
  reduceRun,
  runEndOfError,
  runEndOfJob,
  runHeaderText,
  type GenerationRunState,
  type RunEnd,
} from '@/lib/byok/generation-run-state'
import {
  cancelResumedGeneration,
  followSubmittedJob,
  jobOutcome,
  resumeGeneration,
  type RunUpdate,
} from '@/lib/byok/run-generation'
import { loadPendingJobRun } from '@/lib/pipeline/job-pending'
import { abortPoll, fetchJobStatus } from '@/lib/pipeline/job-poller'
import type { BlockComponentProps } from '@/lib/pipeline/registry'
import { subscribeJob } from '@/lib/remote-comfyui/job-events'
import {
  CANCEL_UNKNOWN,
  LOST_RUN,
  askCancelAgain,
  cancelOutcome,
  clearPendingSubmit,
  findRun,
  loadPendingSubmit,
  markSubmitCancelled,
  newerJob,
  nextLink,
  outputKindOf,
  recordOfJob,
  startRemoteRun,
  type RunLink,
} from '@/lib/remote-comfyui/run'
import type { RemoteRunRequest } from '@/lib/remote-comfyui/types'
import { GENERATION_RUN_STATUS_LABEL } from '@/lib/status'
import type { JobSnapshot } from '@/lib/types'

const POLL_MS = 2000
const CANCEL_CHECK_MS = 1000
const CANCEL_CHECKS = 300

/** A cancel the user asked for, and what came of it on the pod. */
export type CancelState =
  | { kind: 'none' }
  /** `jobId` is null while the job is still being looked for. */
  | { kind: 'asking'; jobId: string | null }
  | { kind: 'answered'; text: string }

const NO_CANCEL: CancelState = { kind: 'none' }
const CANCELLED: RunEnd = { status: 'cancelled', error: null }

function initialLink(blockId: string): RunLink {
  if (typeof window === 'undefined') return 'none'
  if (loadPendingJobRun(blockId)) return nextLink('none', 'reattach')
  return loadPendingSubmit(blockId) ? nextLink('none', 'recover') : 'none'
}

function initialRun(link: RunLink): GenerationRunState {
  return link === 'none' ? IDLE_RUN : reduceRun(IDLE_RUN, { type: 'update', update: { status: 'submitting' } })
}

export function useRemoteRun({ blockId, setOutput, setStatusMessage, setExecutionStatus }: BlockComponentProps) {
  const [link, sendLink] = useReducer(nextLink, blockId, initialLink)
  const [run, dispatch] = useReducer(reduceRun, link, initialRun)
  const [job, setJob] = useState<JobSnapshot | null>(null)
  const [cancel, setCancel] = useState<CancelState>(NO_CANCEL)
  // The run that may still write here: a cancelled one can end after the next has started.
  const attempt = useRef(0)

  const onJob = (next: JobSnapshot) => setJob((current) => newerJob(current, next))
  // The header has the status only. The job's progress is for one step, so it is never a percentage there.
  const onUpdate = (update: RunUpdate) => {
    dispatch({ type: 'update', update })
    setStatusMessage(runHeaderText(update, { percent: false }))
  }

  /** How a job that ended ends the run; sets the outputs when there are any. */
  const settle = (ended: JobSnapshot): RunEnd => {
    const kind = outputKindOf(ended)
    const outcome = jobOutcome(ended, kind)
    switch (outcome.kind) {
      case 'output':
        setOutput('metadata', recordOfJob(ended))
        setOutput(kind, outcome.value)
        return { status: 'completed' }
      case 'cancelled': // the job's message says what happened on the pod
        return { status: 'cancelled', error: ended.message || outcome.error }
      case 'no_output':
      case 'failed':
      case 'timed_out':
        return runEndOfJob(outcome)
      default: {
        const unknown: never = outcome
        return unknown
      }
    }
  }

  /** One run of the pipeline. Rejects with an AbortError when cancelled, and with why it failed. */
  const execute = async (request: RemoteRunRequest, signal: AbortSignal): Promise<void> => {
    attempt.current += 1
    const mine = attempt.current
    const isCurrent = () => attempt.current === mine
    let jobId: string | null = null
    // The pipeline shows the cancel at once; the pod's answer comes later.
    const onAbort = () => {
      if (!isCurrent()) return
      dispatch({ type: 'end', end: CANCELLED })
      setCancel({ kind: 'asking', jobId })
    }
    sendLink('start')
    dispatch({ type: 'start' })
    setJob(null)
    setCancel(NO_CANCEL)
    onUpdate({ status: 'submitting' })
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const ended = await startRemoteRun({
        blockId,
        request,
        signal,
        pollIntervalMs: POLL_MS,
        onUpdate: (update) => { if (isCurrent()) onUpdate(update) },
        onJob: (next) => {
          jobId = next.job_id
          if (isCurrent()) onJob(next)
        },
      })
      const end = settle(ended)
      dispatch({ type: 'end', end })
      if (end.status !== 'completed') throw new Error(end.error ?? 'The run was cancelled.')
      setStatusMessage(GENERATION_RUN_STATUS_LABEL.completed)
    } catch (err) {
      if (isCurrent()) {
        dispatch({ type: 'end', end: runEndOfError(err) })
        // Without a job the submit was refused or never sent: there is nothing to stop.
        if (isAbortError(err)) setCancel(jobId ? { kind: 'asking', jobId } : NO_CANCEL)
      }
      throw err
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (isCurrent()) sendLink('end')
    }
  }

  // After a reload. No runner waits for this run, so the block reports its status itself.
  useEffect(() => {
    if (link !== 'reattached' && link !== 'recovering') return
    let active = true
    const lookup = new AbortController()
    const mine = attempt.current
    const isCurrent = () => active && attempt.current === mine
    const finish = (end: RunEnd, cancelledJob: string | null = null) => {
      dispatch({ type: 'end', end })
      sendLink('end')
      const status = EXECUTION_STATUS_BY_RUN[end.status]
      if (end.status === 'cancelled') {
        setCancel(end.error ? { kind: 'answered', text: end.error } : { kind: 'asking', jobId: cancelledJob })
        setExecutionStatus?.(status)
      } else if (end.status === 'completed') {
        setExecutionStatus?.(status)
      } else {
        setExecutionStatus?.(status, end.error)
      }
    }
    const follow = (jobId: string, promise: Promise<JobSnapshot>) => {
      promise.then(
        (ended) => { if (isCurrent()) finish(settle(ended)) },
        (err: unknown) => {
          if (!isCurrent()) return
          if (!isAbortError(err)) {
            finish(runEndOfError(err))
            return
          }
          cancelResumedGeneration(blockId, jobId)
          finish(CANCELLED, jobId)
        },
      )
    }
    const recover = async (clientRequestId: string) => {
      const found = await findRun(clientRequestId, { signal: lookup.signal })
      if (!isCurrent()) return
      const cancelled = loadPendingSubmit(blockId)?.cancelled === true
      if (!found) {
        clearPendingSubmit(blockId, clientRequestId)
        finish({ status: 'failed', error: LOST_RUN })
        return
      }
      onJob(found)
      if (cancelled) {
        await cancelJob(found.job_id)
        clearPendingSubmit(blockId, clientRequestId)
        if (isCurrent()) finish(CANCELLED, found.job_id)
        return
      }
      const following = followSubmittedJob({
        blockId, job: found, signal: new AbortController().signal, pollIntervalMs: POLL_MS, onUpdate, onJob,
      })
      clearPendingSubmit(blockId, clientRequestId)
      follow(found.job_id, following)
    }

    const resumed = resumeGeneration({ blockId, pollIntervalMs: POLL_MS, onUpdate, onJob })
    const submit = loadPendingSubmit(blockId)
    if (resumed) {
      setExecutionStatus?.('running')
      follow(resumed.jobId, resumed.promise)
    } else if (submit) {
      setExecutionStatus?.('running')
      void recover(submit.clientRequestId)
    }
    return () => {
      active = false
      lookup.abort()
    }
    // Once per mounted block: what it found when it was mounted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blockId])

  const liveJob = isActiveRun(run) ? job?.job_id ?? null : null
  useEffect(() => (
    liveJob === null ? undefined : subscribeJob(liveJob, (next) => setJob((current) => newerJob(current, next)))
  ), [liveJob])

  // After a cancel: wait for what the pod answered, and ask again while the job still runs.
  const stopping = cancel.kind === 'asking' ? cancel.jobId : null
  useEffect(() => {
    if (stopping === null) return
    let done = false
    let checks = 0
    let timer: ReturnType<typeof setTimeout>
    const answer = (text: string) => {
      if (done) return
      done = true
      setCancel({ kind: 'answered', text })
    }
    const read = (next: JobSnapshot, mayAsk: boolean) => {
      const outcome = cancelOutcome(next)
      if (outcome.kind === 'done') answer(outcome.text)
      else if (outcome.kind === 'ask_again' && mayAsk && !done) askCancelAgain(next.job_id)
    }
    const check = async () => {
      checks += 1
      try {
        read(await fetchJobStatus(stopping), true)
      } catch {
        // BlockFlow may be restarting; the next check reads it again.
      }
      if (done) return
      if (checks >= CANCEL_CHECKS) answer(CANCEL_UNKNOWN)
      else timer = setTimeout(check, CANCEL_CHECK_MS)
    }
    timer = setTimeout(check, CANCEL_CHECK_MS)
    const unsubscribe = subscribeJob(stopping, (next) => read(next, false))
    return () => {
      done = true
      clearTimeout(timer)
      unsubscribe()
    }
  }, [stopping])

  /** Cancel a run that no runner follows. */
  const cancelRun = () => {
    const submit = loadPendingSubmit(blockId)
    if (link === 'recovering' && submit && job === null) {
      // Its job is not known yet: it is cancelled when it is found.
      markSubmitCancelled(blockId, submit.clientRequestId)
      dispatch({ type: 'end', end: CANCELLED })
      setCancel({ kind: 'asking', jobId: null })
      setExecutionStatus?.('cancelled')
      return
    }
    abortPoll(blockId)
  }

  return { run, job, link, cancel, execute, cancelRun }
}

export type RemoteRunHandle = ReturnType<typeof useRemoteRun>
