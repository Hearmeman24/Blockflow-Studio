'use client'

import { useId, useState } from 'react'
import { Loader2, Square } from 'lucide-react'
import { usePipelineTabs } from '@/lib/pipeline/tabs-context'

/**
 * The floating run-status widget. While at least one pipeline runs it is a
 * small pill plastered top right next to the canvas Recenter button, saying
 * how many pipelines run. Hovering, focusing or clicking it that pins it
 * slides a card open below the pill with each running pipeline's name, its
 * current block and the block's live status message.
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
  const count = runningTabs.length
  const title = `${count} ${count === 1 ? 'pipeline' : 'pipelines'} running`

  return (
    <div
      className="absolute top-3 right-24 z-50"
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
        className="flex items-center gap-1.5 rounded-md border border-border/70 bg-card/80 px-2 py-1 text-2xs font-medium text-foreground shadow-sm backdrop-blur hover:bg-accent/70 transition-colors"
        title="Show progress of running pipelines"
      >
        <Loader2 className="size-3 shrink-0 animate-spin text-blue-400 motion-reduce:animate-none" />
        <span className="whitespace-nowrap">{title}</span>
      </button>

      {/* The card — slides open below the pill on hover, focus or a pin */}
      <div
        id={detailsId}
        role="group"
        aria-label="Running pipelines"
        aria-hidden={!open}
        inert={!open}
        className={`absolute right-0 top-full mt-1.5 w-64 origin-top-right rounded-xl border border-border/50 bg-card/90 backdrop-blur-md shadow-lg transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none ${
          open
            ? 'opacity-100 translate-y-0'
            : 'opacity-0 -translate-y-1 pointer-events-none'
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
  )
}