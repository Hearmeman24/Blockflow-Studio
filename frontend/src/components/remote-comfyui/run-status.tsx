'use client'

import { AlertPanel } from '@/components/alert-panel'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { isActiveRun } from '@/lib/byok/generation-run-state'
import { useOptionalPipeline } from '@/lib/pipeline/pipeline-context'
import { GENERATION_RUN_STATUS_LABEL, TERMINAL_JOB_STATUSES } from '@/lib/status'
import type { JobSnapshot } from '@/lib/types'
import type { CancelState, RemoteRunHandle } from './use-remote-run'

/**
 * What the run is doing now, or what came of cancelling it. Why a run failed
 * is not repeated here: the block card shows it.
 */
export function RunStatus({ handle }: { handle: RemoteRunHandle }) {
  const { run, job, link, cancel, cancelRun } = handle
  const pipeline = useOptionalPipeline()
  if (!isActiveRun(run)) return <CancelResult cancel={cancel} />
  // The pipeline's own Cancel covers a run it knows about.
  const canCancel = (link === 'recovering' || link === 'reattached') && !pipeline?.isRunning
  return (
    <div className="space-y-1.5">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <p data-testid="remote-run-stage" className="text-2xs min-w-0 break-words">
          {stageOf(job, GENERATION_RUN_STATUS_LABEL[run.status])}
        </p>
        {canCancel && (
          <Button type="button" variant="outline" size="xs" className="shrink-0" onClick={cancelRun}>Cancel run</Button>
        )}
      </div>
      <StepProgress job={job} />
    </div>
  )
}

const hasEnded = (job: JobSnapshot) => TERMINAL_JOB_STATUSES.includes(job.status)

function stageOf(job: JobSnapshot | null, fallback: string): string {
  if (!job) return fallback
  return hasEnded(job) ? 'Finishing…' : job.message || fallback
}

/** A bar for the current step, only when ComfyUI counts it. Its value is read out as the step, not as a percentage. */
function StepProgress({ job }: { job: JobSnapshot | null }) {
  if (!job || job.progress === null || hasEnded(job)) return null
  const percent = Math.round(job.progress * 100)
  const step = job.message || 'Current step'
  return (
    <Progress
      value={percent}
      aria-label={`Current step: ${step}`}
      aria-valuenow={percent}
      aria-valuetext={step}
      className="h-1.5 *:motion-reduce:transition-none"
    />
  )
}

function CancelResult({ cancel }: { cancel: CancelState }) {
  switch (cancel.kind) {
    case 'none':
      return null
    case 'asking':
      return <p role="status" className="text-muted-foreground text-2xs">Asking the pod to stop this job…</p>
    case 'answered':
      return <AlertPanel variant="warning"><p role="status">{cancel.text}</p></AlertPanel>
    default: {
      const unknown: never = cancel
      return unknown
    }
  }
}
