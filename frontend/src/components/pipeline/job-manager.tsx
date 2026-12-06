'use client'

import { useCallback, useId, useState } from 'react'
import { Check, CircleAlert, Loader2, Square } from 'lucide-react'
import { usePipelineTabs, type TabRuntimeInfo } from '@/lib/pipeline/tabs-context'
import { useActiveMcpJobs } from '@/lib/hooks'
import { cancelJob } from '@/lib/byok/api'
import { ACTIVE_STATUSES, type JobSnapshot } from '@/lib/types'

/** What the pill reads for a tab, at a glance, without hovering. */
type PillState = 'checking' | 'running' | 'finished' | 'blocked' | 'stopped'

const WORDS: Record<PillState, string> = {
  checking: 'Checking…',
  running: 'Running',
  finished: 'Finished',
  blocked: 'Blocked',
  stopped: 'Stopped',
}

function stateGlyph(state: PillState) {
  switch (state) {
    case 'checking':
    case 'running':
      return <Loader2 className="size-3 shrink-0 animate-spin text-info motion-reduce:animate-none" />
    case 'finished':
      return <Check className="size-3 shrink-0 text-success" />
    case 'blocked':
      return <CircleAlert className="size-3 shrink-0 text-warning" />
    case 'stopped':
      return <Square className="size-3 shrink-0 text-muted-foreground" />
  }
}

/** The `label · detail` segments the pill and the card show for a state. */
function detailSegments(state: PillState, info: TabRuntimeInfo | undefined): string[] {
  if (state === 'running' || state === 'blocked') {
    const parts: string[] = []
    if (info?.blockLabel) parts.push(info.blockLabel)
    const detail = info?.blockDetail ?? (state === 'running' ? 'Starting…' : undefined)
    if (detail) parts.push(detail)
    return parts
  }
  return []
}

/**
 * The floating run-status pill, mounted once by the app shell so it floats
 * over every route. While at least one pipeline or MCP job runs it is a small
 * pill plastered top right, below the nav bar (top-16) and beside the
 * credits panel (right-72 from xl up, where that panel moves beside the nav
 * bar; below xl it sits under the credits panel at right-4 top-16). Without
 * any hover it reads the state (checking, running, finished, blocked,
 * stopped) and, while a block runs or a run stopped on one, that block and
 * its live status. Hovering, focusing or clicking it that pins it slides a
 * card open below with one row per running pipeline and per running MCP job.
 */
export function JobManager() {
  const {
    tabs,
    activeTabId,
    tabRunStates,
    tabRunOutcomes,
    checkingTabs,
    tabRuntimeInfos,
    setActiveTabId,
    cancelTabPipeline,
  } = usePipelineTabs()
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [pinned, setPinned] = useState(false)
  const detailsId = useId()

  const runningTabs = tabs.filter((tab) => tabRunStates[tab.id] === 'running')
  const otherRunning = runningTabs.filter((tab) => tab.id !== activeTabId)

  const pillStateFor = (tabId: string): { state: PillState; info?: TabRuntimeInfo } | null => {
    if (checkingTabs[tabId]) return { state: 'checking' }
    const runState = tabRunStates[tabId] ?? 'idle'
    if (runState === 'running') return { state: 'running', info: tabRuntimeInfos[tabId] }
    if (runState === 'done') {
      const outcome = tabRunOutcomes[tabId]
      if (outcome === 'failed') return { state: 'blocked', info: tabRuntimeInfos[tabId] }
      if (outcome === 'cancelled') return { state: 'stopped' }
      return { state: 'finished' }
    }
    return null
  }

  const activeView = pillStateFor(activeTabId)

  // MCP jobs never pass through the pipeline runner, so the pill follows them
  // through the job store like every other surface does.
  const mcpJobs = useActiveMcpJobs()
  const mcpRunning = mcpJobs.filter((job) => ACTIVE_STATUSES.includes(job.status))
  const mcpLabel = (job: JobSnapshot) => {
    const label = job.request?.label
    return typeof label === 'string' && label.trim() ? label.trim() : job.model || 'MCP job'
  }
  const stopMcpJob = useCallback((job: JobSnapshot) => { void cancelJob(job.job_id) }, [])

  // Nothing to show: no pipeline state, no other pipeline running, no MCP job.
  if (!activeView && otherRunning.length === 0 && mcpRunning.length === 0) return null

  const open = hovered || focused || pinned
  const pillParts: string[] = []
  const mcpSegment = mcpRunning.length === 1
    ? '1 MCP job running'
    : `${mcpRunning.length} MCP jobs running`
  if (activeView) {
    pillParts.push(WORDS[activeView.state])
    pillParts.push(...detailSegments(activeView.state, activeView.info))
    const busy = activeView.state === 'running' || activeView.state === 'checking'
    if (otherRunning.length > 0 && !busy) {
      pillParts.push(`+${otherRunning.length} running`)
    }
    if (mcpRunning.length > 0) {
      pillParts.push(`+${mcpSegment}`)
    }
  } else {
    if (otherRunning.length > 0) pillParts.push(`${otherRunning.length} running`)
    if (mcpRunning.length > 0) pillParts.push(mcpSegment)
  }

  // The card lists the running pipelines; with none, the shown pipeline's own row.
  const cardTabs = runningTabs.length > 0
    ? runningTabs
    : activeView && activeView.state !== 'checking' && activeView.state !== 'running'
      ? tabs.filter((tab) => tab.id === activeTabId)
      : []

  return (
    <div
      className="fixed right-4 top-16 z-40 xl:top-4 xl:right-72"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      {/* The pill — plastered on top, small */}
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => setPinned((prev) => !prev)}
        className="flex max-w-64 items-center gap-1.5 rounded-md border border-border/70 bg-card/80 px-2 py-1 text-2xs font-medium text-foreground shadow-sm backdrop-blur hover:bg-accent/70 transition-colors"
        title="Show progress of running pipelines and MCP jobs"
      >
        {stateGlyph(activeView?.state ?? 'running')}
        <span className="truncate whitespace-nowrap">{pillParts.join(' · ')}</span>
      </button>

      {/* The card — slides open below the pill on hover, focus or a pin */}
      <div
        id={detailsId}
        role="group"
        aria-label="Pipeline runs"
        aria-hidden={!open}
        inert={!open}
        className={`absolute right-0 top-full mt-1.5 w-64 origin-top-right rounded-xl border border-border/50 bg-card/90 backdrop-blur-md shadow-lg transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none ${
          open
            ? 'opacity-100 translate-y-0'
            : 'opacity-0 -translate-y-1 pointer-events-none'
        }`}
      >
        {cardTabs.map((tab) => {
          const view = pillStateFor(tab.id)
          const info = tabRuntimeInfos[tab.id]
          const isActive = tab.id === activeTabId
          const isRunning = view?.state === 'running' || view?.state === 'checking'
          const detailLine = view
            ? view.state === 'finished'
              ? WORDS.finished
              : view.state === 'stopped'
                ? WORDS.stopped
                : detailSegments(view.state, info).join(' · ') || WORDS[view.state]
            : ''
          return (
            <div
              key={tab.id}
              className={`flex items-center gap-2 px-3 py-1.5 text-xs transition-colors ${
                isActive ? 'bg-accent/20' : 'hover:bg-accent/10'
              }`}
            >
              {stateGlyph(view?.state ?? 'running')}
              <button
                type="button"
                onClick={() => setActiveTabId(tab.id)}
                className="flex-1 min-w-0 text-left"
              >
                <p className="truncate text-foreground font-medium">{tab.label}</p>
                <p className="truncate text-muted-foreground text-2xs">{detailLine}</p>
              </button>
              {isRunning && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    cancelTabPipeline(tab.id)
                  }}
                  className="shrink-0 p-0.5 rounded hover:bg-red-500/20 text-muted-foreground hover:text-red-400 transition-colors"
                  title={`Stop ${tab.label}`}
                >
                  <Square className="size-3 fill-current" />
                </button>
              )}
            </div>
          )
        })}
        {mcpRunning.map((job) => {
          const label = mcpLabel(job)
          return (
            <div key={job.job_id} className="flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-accent/10 transition-colors">
              {stateGlyph('running')}
              <div className="flex-1 min-w-0">
                <p className="truncate text-foreground font-medium">{label}</p>
                <p className="truncate text-muted-foreground text-2xs">MCP job</p>
              </div>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  stopMcpJob(job)
                }}
                className="shrink-0 p-0.5 rounded hover:bg-red-500/20 text-muted-foreground hover:text-red-400 transition-colors"
                title={`Stop ${label}`}
              >
                <Square className="size-3 fill-current" />
              </button>
            </div>
          )
        })}
      </div>
    </div>
  )
}