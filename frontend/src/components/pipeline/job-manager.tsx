'use client'

import { useId, useState } from 'react'
import { Loader2, Square, ChevronDown } from 'lucide-react'
import { usePipelineTabs } from '@/lib/pipeline/tabs-context'

/**
 * The floating run-status widget. It appears while at least one pipeline runs,
 * stays plastered top right next to the canvas Recenter button with the
 * pipeline name on it, and slides open on hover, keyboard focus or a click
 * that pins it, showing each running pipeline's current block and its live
 * status message.
 */
export function JobManager() {
  const {
    tabs,
    activeTabId,
    tabRunStates,
    tabRuntimeInfos,
    setActiveTabId,
    cancelTabPipeline,
  } = usePipelineTabs()
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [pinned, setPinned] = useState(false)
  const detailsId = useId()

  const runningTabs = tabs.filter((tab) => tabRunStates[tab.id] === 'running')

  // Show only while at least one tab is running.
  if (runningTabs.length === 0) return null

  const open = hovered || focused || pinned
  const isSingle = runningTabs.length === 1
  const title = isSingle ? runningTabs[0].label : `${runningTabs.length} pipelines running`

  return (
    <div
      className="absolute top-3 right-24 z-50 w-64"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      <div className="rounded-xl border border-border/50 bg-card/90 backdrop-blur-md shadow-lg overflow-hidden">
        {/* Header — the pipeline name, plastered on top */}
        <button
          type="button"
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={() => setPinned((prev) => !prev)}
          className="flex items-center gap-1.5 w-full px-3 py-2 text-xs font-medium text-foreground hover:bg-accent/30 transition-colors"
          title={isSingle ? `Show progress for ${title}` : 'Show progress of running pipelines'}
        >
          <Loader2 className="size-3.5 shrink-0 animate-spin text-blue-400 motion-reduce:animate-none" />
          <span className="truncate">{title}</span>
          <ChevronDown
            className={`size-3.5 shrink-0 ml-auto text-muted-foreground transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
          />
        </button>

        {/* Details — slide open on hover, focus or a pin */}
        <div
          id={detailsId}
          role="group"
          aria-label="Running pipelines"
          aria-hidden={!open}
          inert={!open}
          className={`overflow-y-auto transition-[max-height,opacity] duration-200 ease-out motion-reduce:transition-none ${
            open
              ? 'max-h-80 opacity-100 border-t border-border/30'
              : 'max-h-0 opacity-0 overflow-hidden pointer-events-none'
          }`}
        >
          {runningTabs.map((tab) => {
            const info = tabRuntimeInfos[tab.id]
            const isActive = tab.id === activeTabId
            return (
              <div
                key={tab.id}
                className={`flex items-center gap-2 px-3 py-1.5 text-xs transition-colors ${
                  isActive ? 'bg-accent/20' : 'hover:bg-accent/10'
                }`}
              >
                <Loader2 className="size-3 shrink-0 animate-spin text-blue-400 motion-reduce:animate-none" />
                <button
                  type="button"
                  onClick={() => setActiveTabId(tab.id)}
                  className="flex-1 min-w-0 text-left"
                >
                  <p className="truncate text-foreground font-medium">{tab.label}</p>
                  <p className="truncate text-muted-foreground text-2xs">
                    {info?.runningBlockLabel ? (
                      <>
                        <span>{info.runningBlockLabel}</span>
                        <span className="mx-1">·</span>
                        <span>{info.statusMessage ?? 'Running…'}</span>
                      </>
                    ) : (
                      info?.statusMessage ?? 'Starting…'
                    )}
                  </p>
                </button>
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
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}