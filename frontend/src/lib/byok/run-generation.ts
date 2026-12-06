'use client'

/**
 * One generation run: validate -> submit -> poll the job store, with
 * cancellation and resume after reload. React-free so blocks and tests share it.
 */
import { abortError as cancelled } from '@/lib/abort'
import type { GenerationMeta, ImageRef } from '@/lib/image-ref'
import { readJobCost, readPriceCheck } from './cost'
import type { VideoRef } from '@/lib/video-ref'
import { loadPendingJobRun, type PendingJobRun } from '@/lib/pipeline/job-pending'
import { JOB_SNAPSHOT_POLLING, abortPoll, resumePendingPoll, startNewPendingPoll } from '@/lib/pipeline/job-poller'
import { GENERATION_RUN_STATUS_BY_JOB, type GenerationRunStatus } from '@/lib/status'
import type { JobSnapshot, JobSource } from '@/lib/types'
import { cancelJob, newClientRequestId, submitGeneration, validateGeneration } from './api'
import type { GenerationIssue, GenerationRequest } from './types'

/** A generation block's run status; declared in `@/lib/status`. */
export type RunStatus = GenerationRunStatus

export interface RunUpdate {
  status: RunStatus
  jobId?: string
  progress?: number | null
  message?: string | null
  /** Warnings from validation (errors stop the run instead). */
  issues?: GenerationIssue[]
}

export class GenerationRunError extends Error {
  readonly issues: GenerationIssue[]
  readonly kind: string
  constructor(message: string, kind: string, issues: GenerationIssue[] = []) {
    super(message)
    this.name = 'GenerationRunError'
    this.kind = kind
    this.issues = issues
  }
}

const PENDING_KIND = 'generation'

const abortError = () => cancelled('Generation cancelled')

function errorsOf(issues: GenerationIssue[]): GenerationIssue[] {
  return issues.filter((i) => i.severity === 'error')
}

function issuesMessage(issues: GenerationIssue[]): string {
  const errors = errorsOf(issues)
  if (errors.length === 1) return errors[0].message
  return `Fix ${errors.length} issues before running: ${errors.map((e) => e.message).join(' ')}`
}

function pollJob(
  blockId: string,
  pending: PendingJobRun | null,
  pollIntervalMs: number | undefined,
  onUpdate: ((u: RunUpdate) => void) | undefined,
  onJob?: (job: JobSnapshot) => void,
): Promise<JobSnapshot> | null {
  const params = {
    blockId,
    pollIntervalMs,
    // The backend owns timeouts (TIMED_OUT); the client never gives up on a paid job.
    maxPollMs: null,
    ...JOB_SNAPSHOT_POLLING,
    getArtifact: (snapshot: JobSnapshot) => snapshot,
    onProgress: (_stats: unknown, progress: Array<{ job: JobSnapshot | null }>) => {
      const snapshot = progress[0]?.job
      if (!snapshot) return
      onJob?.(snapshot)
      onUpdate?.({
        status: GENERATION_RUN_STATUS_BY_JOB[snapshot.status] ?? 'running',
        jobId: snapshot.job_id,
        progress: snapshot.progress,
        message: snapshot.message,
      })
    },
  }
  const promise = pending ? startNewPendingPoll({ ...params, pending }) : resumePendingPoll(params)
  if (!promise) return null
  return promise.then((result) => {
    const snapshot = result.artifacts[0]
    if (!snapshot) throw new GenerationRunError('The job status could not be read.', 'unknown')
    return snapshot
  })
}

export interface RunGenerationOptions {
  blockId: string
  request: GenerationRequest
  signal: AbortSignal
  pollIntervalMs?: number
  onUpdate?: (update: RunUpdate) => void
  /** Who started it; a pipeline block is the default. */
  source?: JobSource
  /** The name for the Artifacts run the backend records for this job, if it records one. */
  label?: string
  /** The character this run belongs to (a character sheet). */
  characterId?: string
}

/**
 * Resolves with the job's terminal snapshot (read it with `jobOutcome`).
 * Rejects with an AbortError when cancelled, and with a `GenerationRunError`
 * when validation, submit or the poll fails.
 */
export async function runGeneration({
  blockId, request, signal, pollIntervalMs, onUpdate, source = 'pipeline', label, characterId,
}: RunGenerationOptions): Promise<JobSnapshot> {
  if (signal.aborted) throw abortError()
  onUpdate?.({ status: 'validating' })
  const validation = await validateGeneration(request, signal)
  if (!validation.ok) throw new GenerationRunError(issuesMessage(validation.issues), 'validation', validation.issues)
  if (signal.aborted) throw abortError()

  onUpdate?.({ status: 'submitting', issues: validation.issues })
  // Not passed the signal: once the request is sent the job may exist, so the
  // response is always read and the job cancelled if the run was aborted.
  const submitted = await submitGeneration({
    ...request,
    source,
    client_request_id: newClientRequestId(),
    ...(label ? { label } : {}),
    ...(characterId ? { character_id: characterId } : {}),
  })
  if (!submitted.ok) {
    if (signal.aborted) throw abortError()
    throw new GenerationRunError(
      submitted.kind === 'validation' && errorsOf(submitted.issues).length > 0 ? issuesMessage(submitted.issues) : submitted.error,
      submitted.kind,
      submitted.issues,
    )
  }
  return followSubmittedJob({ blockId, job: submitted.job, signal, pollIntervalMs, onUpdate })
}

export interface FollowJobOptions {
  blockId: string
  job: JobSnapshot
  signal: AbortSignal
  pollIntervalMs?: number
  onUpdate?: (update: RunUpdate) => void
  /** Every snapshot the poll reads. */
  onJob?: (job: JobSnapshot) => void
}

/**
 * Follow a job that was just submitted until it ends. Its id is stored first,
 * so a reload can rejoin it (`resumeGeneration`). When the run is aborted, also
 * if that was before the job existed, the job is cancelled.
 */
export async function followSubmittedJob({ blockId, job, signal, pollIntervalMs, onUpdate, onJob }: FollowJobOptions): Promise<JobSnapshot> {
  const jobId = job.job_id
  if (signal.aborted) {
    await cancelJob(jobId)
    throw abortError()
  }
  onUpdate?.({ status: 'queued', jobId, progress: job.progress, message: job.message })

  const onAbort = () => {
    abortPoll(blockId)
    void cancelJob(jobId)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const pending: PendingJobRun = {
      kind: PENDING_KIND,
      total: 1,
      submissionFailures: 0,
      submitted: [{ idx: 0, jobId }],
      startedAt: Date.now(),
    }
    const snapshot = await pollJob(blockId, pending, pollIntervalMs, onUpdate, onJob)!
    if (signal.aborted) throw abortError()
    return snapshot
  } catch (err) {
    if (signal.aborted) throw abortError()
    throw err
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export interface ResumedGeneration {
  jobId: string
  promise: Promise<JobSnapshot>
}

/** Rejoin a job submitted before a reload, or null when the block has none pending. */
export function resumeGeneration({
  blockId,
  pollIntervalMs,
  onUpdate,
  onJob,
}: {
  blockId: string
  pollIntervalMs?: number
  onUpdate?: (update: RunUpdate) => void
  onJob?: (job: JobSnapshot) => void
}): ResumedGeneration | null {
  const pending = loadPendingJobRun(blockId)
  if (!pending || pending.kind !== PENDING_KIND) return null
  const promise = pollJob(blockId, null, pollIntervalMs, onUpdate, onJob)
  if (!promise) return null
  return { jobId: pending.submitted[0].jobId, promise }
}

/** Stop following a resumed job and ask the backend to cancel it. */
export function cancelResumedGeneration(blockId: string, jobId: string): void {
  abortPoll(blockId)
  void cancelJob(jobId)
}

const GENERIC_FAILURE = 'The generation failed. Try again, or check the provider status.'

/** What a generation block's output port receives from a completed job. */
export type GenerationOutputValue = ImageRef | VideoRef | Array<ImageRef | VideoRef>

/**
 * How a terminal job ended, for the block: its output, or why there is none.
 * Job errors are shown as the backend wrote them. A normal run and a run
 * resumed after a reload both read this (see `runEndOfJob`).
 */
export type JobOutcome =
  | { kind: 'output'; value: GenerationOutputValue }
  | { kind: 'no_output'; error: string }
  | { kind: 'failed'; error: string; errorKind: string }
  | { kind: 'cancelled'; error: string }
  | { kind: 'timed_out'; error: string; errorKind: string }

export function jobOutcome(job: JobSnapshot, kind: 'image' | 'video'): JobOutcome {
  switch (job.status) {
    case 'COMPLETED': {
      // Which job made the output and what it cost travels with the ref, for viewers.
      const price_check = readPriceCheck(job.price_check)
      const meta: GenerationMeta = {
        job_id: job.job_id, provider: job.provider, model: job.model, cost: readJobCost(job.cost),
        ...(price_check ? { price_check } : {}),
        // What the job sent, for Artifacts (lib/sent-details).
        ...(job.sent !== undefined ? { sent: job.sent } : {}),
      }
      const refs = job.outputs
        .filter((o) => o.kind === kind && (o.local_url || o.url))
        .map((o) => {
          const local = o.local_url || o.url
          const url = /^https?:\/\//i.test(o.url) ? o.url : undefined
          return kind === 'image'
            ? ({ kind: 'image-ref', local, ...(url ? { url } : {}), meta } as ImageRef)
            : ({ kind: 'video-ref', local, ...(url ? { url } : {}), meta } as VideoRef)
        })
      if (refs.length === 0) return { kind: 'no_output', error: `The job finished without ${kind === 'image' ? 'an image' : 'a video'}.` }
      return { kind: 'output', value: refs.length === 1 ? refs[0] : refs }
    }
    case 'CANCELLED':
      return { kind: 'cancelled', error: job.error?.message || 'The generation was cancelled.' }
    case 'TIMED_OUT':
      return { kind: 'timed_out', error: job.error?.message || 'The provider did not finish in time.', errorKind: job.error?.kind ?? 'timeout' }
    case 'FAILED':
    case 'QUEUED':
    case 'RUNNING':
      // A poll resolves only on a terminal job; an active one here is a failure, never an output.
      return { kind: 'failed', error: job.error?.message || GENERIC_FAILURE, errorKind: job.error?.kind ?? 'unknown' }
  }
}

/** The output port value for a completed job; throws a `GenerationRunError` for any other outcome. */
export function jobOutputValue(job: JobSnapshot, kind: 'image' | 'video'): GenerationOutputValue {
  const outcome = jobOutcome(job, kind)
  switch (outcome.kind) {
    case 'output':
      return outcome.value
    case 'no_output':
      throw new GenerationRunError(outcome.error, 'no_output')
    case 'cancelled':
      throw new GenerationRunError(outcome.error, 'cancelled')
    case 'failed':
    case 'timed_out':
      throw new GenerationRunError(outcome.error, outcome.errorKind)
  }
}
