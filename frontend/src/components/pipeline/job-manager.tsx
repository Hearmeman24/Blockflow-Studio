'use client'

import { useState } from 'react'
import { CircleAlert, Loader2, Square } from 'lucide-react'
import { usePipelineTabs, type TabRuntimeInfo } from '@/lib/pipeline/tabs-context'
import { useActiveMcpJobs } from '@/lib/hooks'
import { cancelJob } from '@/lib/byok/api'
import { ACTIVE_STATUSES, type JobSnapshot } from '@/lib/types'

/** The status words the card shows, per kind of active job. */
const STATUS_WORDS = {
  checking: 'Checking…',
  running: 'Running',
  queued: 'Queued',
} as const

function stateGlyph(active: boolean) {
  if (active) return <Loader2 className="size-3 shrink-0 animate-spin text-blue-400 motion-reduce:animate-none" aria-hidden />
  return <CircleAlert className="size-3 shrink-0 text-warning" aria-hidden />
}

/** The detail line of a pipeline tab's row: the running block and its status. */
function pipelineDetail(info: TabRuntimeInfo | undefined, checking: boolean): string {
  if (checking) return STATUS_WORDS.checking
  const parts: string[] = []
  if (info?.blockLabel) parts.push(info.blockLabel)
  const detail = info?.blockDetail ?? STATUS_WORDS.running
  if (detail) parts.push(detail)
  return parts.join(' · ')
}

/** The detail line of an MCP job's row: its status word, percent, message. */
function mcpDetail(job: JobSnapshot): string {
  const parts: string[] = []
  if (job.status === 'QUEUED') parts.push(STATUS_WORDS.queued)
  const pct = typeof job.progress === 'number' && Number.isFinite(job.progress)
    ? `${Math.round(job.progress * 100)}%`
    : null
  if (pct) parts.push(pct)
  if (job.message) parts.push(job.message)
  return parts.length > 0 ? parts.join(' · ') : STATUS_WORDS.running
}

/** The ring colour and the status word the bubble itself reads. */
function bubbleStatus(running: boolean, queuedOnly: boolean): { ring: string; word: string } {
  if (running) return { ring: 'ring-2 ring-blue-500/60', word: STATUS_WORDS.running }
  if (queuedOnly) return { ring: 'ring-2 ring-muted-foreground/40', word: STATUS_WORDS.queued }
  return { ring: 'ring-1 ring-border/70', word: STATUS_WORDS.running }
}

/**
 * The floating run bubble, mounted once by the app shell so it floats over
 * every route. A circular button shows the number of active jobs: pipeline
 * runs in flight and MCP jobs, with a ring around it that reads the current
 * status (blue while jobs run, neutral while they are only queued). With none
 * active it stays away. It sits left of and above the bottom-right corner so
 * it never covers the corner itself. Hovering, keyboard focus or a click opens
 * a card above the bubble with one row per active job and its current status;
 * each row can be stopped. The motion is scale/fade from the bubble's own
 * corner, and reduced-motion users get the card without the animation.
 */
export function JobManager() {
  const {
    tabs,
    tabRunStates,
    checkingTabs,
    tabRuntimeInfos,
    setActiveTabId,
    cancelTabPipeline,
  } = usePipelineTabs()
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [pinned, setPinned] = useState(false)

  // MCP jobs never pass through the pipeline runner, so the bubble follows
  // them through the job store like every other surface does.
  const mcpJobs = useActiveMcpJobs()
  const mcpRunning = mcpJobs.filter((job) => ACTIVE_STATUSES.includes(job.status))

  const runningTabs = tabs.filter((tab) => tabRunStates[tab.id] === 'running')
  const count = runningTabs.length + mcpRunning.length
  const anyRunning = runningTabs.length > 0 || mcpRunning.some((job) => job.status === 'RUNNING')
  const queuedOnly = !anyRunning && mcpRunning.length > 0
  const status = bubbleStatus(anyRunning, queuedOnly)
  const mcpLabel = (job: JobSnapshot) => {
    const label = job.request?.label
    return typeof label === 'string' && label.trim() ? label.trim() : job.model || 'MCP job'
  }

  // Nothing to show: no pipeline run and no MCP job is active.
  if (count === 0) return null

  const open = hovered || focused || pinned

  return (
    <div
      className="fixed bottom-8 right-8 z-40"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      {/* The card — opens above the bubble on hover, focus or a pin */}
      <div
        role="group"
        aria-label="Active jobs"
        aria-hidden={!open}
        inert={!open}
        className={`absolute bottom-full right-0 mb-2 w-72 origin-bottom-right rounded-xl border border-border/50 bg-card/90 backdrop-blur-md shadow-lg transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none ${
          open
            ? 'opacity-100 scale-100'
            : 'opacity-0 scale-90 pointer-events-none'
        }`}
      >
        {runningTabs.map((tab) => {
          const checking = checkingTabs[tab.id] ?? false
          return (
            <div
              key={tab.id}
              className="flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-accent/10 transition-colors"
            >
              {stateGlyph(true)}
              <button
                type="button"
                onClick={() => setActiveTabId(tab.id)}
                className="flex-1 min-w-0 text-left"
              >
                <p className="truncate text-foreground font-medium">{tab.label}</p>
                <p className="truncate text-muted-foreground text-2xs">
                  {pipelineDetail(tabRuntimeInfos[tab.id], checking)}
                </p>
              </button>
              <button
                type="button"
                onClick={() => cancelTabPipeline(tab.id)}
                className="shrink-0 p-0.5 rounded hover:bg-red-500/20 text-muted-foreground hover:text-red-400 transition-colors"
                title={`Stop ${tab.label}`}
              >
                <Square className="size-3 fill-current" />
              </button>
            </div>
          )
        })}
        {mcpRunning.map((job) => {
          const label = mcpLabel(job)
          return (
            <div key={job.job_id} className="flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-accent/10 transition-colors">
              {stateGlyph(job.status === 'RUNNING')}
              <div className="flex-1 min-w-0">
                <p className="truncate text-foreground font-medium">{label}</p>
                <p className="truncate text-muted-foreground text-2xs">{mcpDetail(job)}</p>
              </div>
              <button
                type="button"
                onClick={() => void cancelJob(job.job_id)}
                className="shrink-0 p-0.5 rounded hover:bg-red-500/20 text-muted-foreground hover:text-red-400 transition-colors"
                title={`Stop ${label}`}
              >
                <Square className="size-3 fill-current" />
              </button>
            </div>
          )
        })}
      </div>

      {/* The bubble — a circle showing the number of active jobs, with a ring
          that reads the current status */}
      <button
        type="button"
        aria-expanded={open}
        aria-label={`Active jobs: ${count}`}
        title={`${status.word} — ${count} ${count === 1 ? 'job' : 'jobs'} active, hover for details`}
        onClick={() => setPinned((prev) => !prev)}
        className={`flex size-12 items-center justify-center rounded-full border border-border/70 bg-card/80 text-sm font-semibold text-foreground shadow-lg backdrop-blur transition-transform duration-200 ease-out hover:scale-105 motion-reduce:transition-none motion-reduce:hover:scale-100 ${status.ring}`}
      >
        {count}
      </button>
    </div>
  )
}