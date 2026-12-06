'use client'

/**
 * The Artifacts viewer: one run, large. The media sits on the left (about
 * 70 %), fitted without cropping or upscaling, with previous/next arrows and a
 * strip of the run's other outputs; the metadata sits on the right (about
 * 30 %) and scrolls on its own: model, provider, cost, time, duration, status,
 * the settings, LoRAs, prompt (with Copy) and references it sent (`runSent`), and the Restore and
 * Favorite actions. Below medium width the panes stack and the dialog scrolls.
 * ←/→ move through the runs on the page without closing the dialog.
 *
 * The open run is named by its id, not its position, so a refresh that adds
 * runs above it does not switch it. When it leaves the list (its favourite
 * turned off under "Favorites only", say) it stays shown until closed, and
 * the arrows go to the runs that were beside it.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AlertTriangle, ChevronLeft, ChevronRight, FileText, Music } from 'lucide-react'
import { ReferenceThumbs } from './reference-thumbs'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import {
  findPrimaryArtifact, primaryMeta, runFailure, runOutputs, runProviderId, runSent, type RunMedia,
} from '@/lib/artifacts/run-media'
import { findModel, providerName } from '@/lib/byok/catalog'
import { formatJobCost } from '@/lib/byok/cost'
import { useProviderCatalog } from '@/lib/byok/use-provider-catalog'
import { fmtDurationSeconds, formatRelativeTime } from '@/lib/format-time'
import { runStatusBadge } from '@/lib/status'
import type { RunEntry } from '@/lib/types'
import { cn } from '@/lib/utils'
import { CopyPromptButton, FavoriteRunButton, RestoreButton, useRestoreRun, useRunFavorite } from './run-actions'
import { ThumbImage } from './thumb-image'
import { POSTER_WIDTH, STRIP_WIDTH, thumbnailUrl } from '@/lib/artifacts/thumbnail'

export interface ArtifactViewerProps {
  /** The runs on the current page, in grid order. */
  runs: readonly RunEntry[]
  /** The id of the run shown, or null when the viewer is closed. */
  openId: string | null
  onOpenChange: (id: string | null) => void
  onFavoriteToggled?: () => void
  /** More icon actions for the open run, after Favorite. */
  extraActions?: (run: RunEntry) => ReactNode
}

/** Keys that media controls and text fields use themselves. */
function ownsArrowKeys(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.matches('input, textarea, video, audio, [role="slider"]') || target.isContentEditable)
}

export function ArtifactViewer({ runs, openId, onOpenChange, onFavoriteToggled, extraActions }: ArtifactViewerProps) {
  // The open run as last seen in the list, and where it was.
  const [last, setLast] = useState<{ run: RunEntry; index: number } | null>(null)
  const found = openId === null ? -1 : runs.findIndex((r) => r.id === openId)
  if (found >= 0 && (last?.run !== runs[found] || last.index !== found)) setLast({ run: runs[found], index: found })
  const detached = found < 0 && openId !== null && last?.run.id === openId ? last : null
  const run = found >= 0 ? runs[found] : detached?.run
  const prevRun = found >= 0 ? runs[found - 1] : detached ? runs[detached.index - 1] : undefined
  const nextRun = found >= 0 ? runs[found + 1] : detached ? runs[detached.index] : undefined

  // The output picked in the strip, for the run it was picked in (another run starts at its first).
  const [pick, setPick] = useState<{ runId: string; index: number } | null>(null)
  const selected = run && pick?.runId === run.id ? pick.index : 0

  const shownId = useRef<string | null>(null)
  useEffect(() => {
    if (run) shownId.current = run.id
  }, [run])

  const go = (delta: number) => {
    const target = delta < 0 ? prevRun : nextRun
    if (target) onOpenChange(target.id)
  }

  // ←/→ on the whole document while open: focus can drop to the page when the
  // arrow button that was used becomes disabled at the first or last run.
  const goRef = useRef(go)
  useEffect(() => {
    goRef.current = go
  })
  const open = !!run
  useEffect(() => {
    if (!open) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || ownsArrowKeys(e.target)) return
      if (e.key === 'ArrowLeft') goRef.current(-1)
      else if (e.key === 'ArrowRight') goRef.current(1)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  return (
    <Dialog open={!!run} onOpenChange={(open) => { if (!open) onOpenChange(null) }}>
      {run && (
        <DialogContent
          onCloseAutoFocus={(e) => {
            // Return focus to the tile of the run shown last (it may differ from the one opened).
            const id = shownId.current
            const tile = id ? document.querySelector<HTMLElement>(`[data-run-tile="${CSS.escape(id)}"]`) : null
            if (tile) {
              e.preventDefault()
              tile.focus()
            }
          }}
          className={cn(
            'flex flex-col gap-2 overflow-y-auto p-2 sm:max-w-[calc(100%-4rem)] md:flex-row md:overflow-hidden',
            // Most of the viewport, with margins: no static size class covers this.
            'h-[calc(100dvh-2rem)] sm:h-[calc(100dvh-4rem)]',
            'motion-reduce:animate-none',
          )}
        >
          <section aria-label="Media" className="bg-muted/30 relative flex shrink-0 flex-col rounded-lg md:min-w-0 md:shrink md:basis-7/10">
            <MediaPane run={run} selected={selected} onSelect={(index) => setPick({ runId: run.id, index })} />
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label="Previous run"
              disabled={!prevRun}
              onClick={() => go(-1)}
              className="bg-background/70 absolute left-2 top-1/2 -translate-y-1/2 backdrop-blur-sm"
            >
              <ChevronLeft aria-hidden />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label="Next run"
              disabled={!nextRun}
              onClick={() => go(1)}
              className="bg-background/70 absolute right-2 top-1/2 -translate-y-1/2 backdrop-blur-sm"
            >
              <ChevronRight aria-hidden />
            </Button>
          </section>
          <aside aria-label="Details" className="bg-muted/30 shrink-0 rounded-lg p-4 md:min-w-0 md:shrink md:basis-3/10 md:overflow-y-auto">
            <DetailsPane
              key={run.id}
              run={run}
              selected={selected}
              onFavoriteToggled={onFavoriteToggled}
              extraActions={extraActions}
              onClose={() => onOpenChange(null)}
            />
          </aside>
        </DialogContent>
      )}
    </Dialog>
  )
}

function MediaView({ media, name, className }: { media: RunMedia; name: string; className?: string }) {
  if (media.kind === 'image') {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={media.url} alt={name} className={cn('max-h-full max-w-full object-contain', className)} />
  }
  if (media.kind === 'video') {
    const poster = thumbnailUrl(media.url, POSTER_WIDTH)
    return (
      <video
        src={media.url}
        // A local file shows its thumbnail before it plays; any other its own first frame.
        poster={poster ?? undefined}
        aria-label={name}
        controls
        playsInline
        preload="metadata"
        className={cn('max-h-full max-w-full object-contain', className)}
      />
    )
  }
  return (
    <div className="flex w-full max-w-md flex-col items-center gap-4">
      <div className="bg-muted text-muted-foreground flex size-24 items-center justify-center rounded-full">
        <Music aria-hidden className="size-10" />
      </div>
      <audio src={media.url} controls preload="metadata" aria-label={`Audio for ${name}`} className="w-full">
        <track kind="captions" />
      </audio>
    </div>
  )
}

function MediaPane({ run, selected, onSelect }: { run: RunEntry; selected: number; onSelect: (index: number) => void }) {
  const outputs = useMemo(() => runOutputs(run), [run])
  const current = outputs[Math.min(selected, Math.max(0, outputs.length - 1))]
  const name = run.name || 'Run'
  return (
    <>
      {/* Stacked: a fixed share of the screen; side by side: the full height. */}
      <div className="flex h-[60dvh] min-h-0 items-center justify-center p-2 md:h-auto md:flex-1">
        {current ? (
          <MediaView media={current} name={name} />
        ) : (
          <div className="text-muted-foreground flex flex-col items-center gap-2 text-sm">
            <FileText aria-hidden className="size-8" />
            No media in this run.
          </div>
        )}
      </div>
      {outputs.length > 1 && (
        <ul aria-label="Outputs" className="flex shrink-0 gap-2 overflow-x-auto px-2 pb-2">
          {outputs.map((o, i) => (
            <li key={`${o.url}-${i}`}>
              <button
                type="button"
                aria-label={`Output ${i + 1}`}
                aria-current={i === selected}
                onClick={() => onSelect(i)}
                className={cn(
                  'focus-visible:ring-ring block size-14 overflow-hidden rounded-md border-2 outline-none focus-visible:ring-2',
                  i === selected ? 'border-foreground' : 'border-transparent opacity-70 hover:opacity-100',
                )}
              >
                {o.kind === 'image' || o.kind === 'video' ? (
                  <ThumbImage
                    src={o.url}
                    alt=""
                    width={STRIP_WIDTH}
                    className="size-full object-cover"
                    fallback={o.kind === 'image' ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={o.url} alt="" className="size-full object-cover" />
                    ) : (
                      <video src={`${o.url}#t=0.1`} muted preload="metadata" className="size-full object-cover" />
                    )}
                  />
                ) : (
                  <Music aria-hidden className="m-auto size-5" />
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[6.5rem_1fr] gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  )
}

function DetailsPane({ run, selected, onFavoriteToggled, extraActions, onClose }: { run: RunEntry; selected: number; onFavoriteToggled?: () => void; extraActions?: (run: RunEntry) => ReactNode; onClose: () => void }) {
  const { catalog } = useProviderCatalog()
  const restoreRun = useRestoreRun()
  const { fav, toggle } = useRunFavorite(run, onFavoriteToggled)
  const primary = useMemo(() => findPrimaryArtifact(run.block_results ?? []), [run])
  const meta = primaryMeta(primary)
  const providerId = runProviderId(run, primary)
  // What the output shown on the left was made with (each output of a run can differ).
  const shownUrl = useMemo(() => runOutputs(run, primary)[selected]?.url, [run, primary, selected])
  const { model: modelId, prompt, settings, loras, references, test } = useMemo(() => runSent(run, primary, shownUrl), [run, primary, shownUrl])
  const failure = runFailure(run)
  const name = run.name || 'Run'
  const created = new Date(run.created_at)
  const badge = runStatusBadge(run.status)
  const statusLabel = badge?.label ?? null

  return (
    <div className="space-y-5 text-xs">
      <div className="flex items-start gap-2 pr-8">
        <DialogTitle className="min-w-0 flex-1 text-sm leading-snug font-medium break-words">{name}</DialogTitle>
      </div>
      <DialogDescription className="sr-only">The run&apos;s media and the details of how it was made.</DialogDescription>
      <div className="-ml-2 flex items-center gap-0.5">
        <RestoreButton name={name} onRestore={() => { onClose(); restoreRun(run) }} className="size-8" />
        <FavoriteRunButton name={name} fav={fav} onToggle={toggle} />
        {extraActions?.(run)}
      </div>

      {test && (
        <section className="space-y-1.5">
          <h3 className="text-muted-foreground text-2xs font-medium uppercase tracking-wide">{test.label}</h3>
          <p className="break-words leading-relaxed">{test.description}</p>
        </section>
      )}

      <dl className="space-y-1.5">
        {modelId && <Row label="Model">{findModel(catalog, modelId)?.name ?? modelId}</Row>}
        {providerId && <Row label="Provider">{providerName(catalog, providerId)}</Row>}
        {meta?.cost && <Row label="Cost">{formatJobCost(meta.cost)}</Row>}
        {!Number.isNaN(created.getTime()) && (
          <Row label="Created">
            {created.toLocaleString()} <span className="text-muted-foreground">({formatRelativeTime(run.created_at)})</span>
          </Row>
        )}
        {typeof run.duration_ms === 'number' && run.duration_ms > 0 && <Row label="Took">{fmtDurationSeconds(run.duration_ms / 1000)}</Row>}
        {statusLabel && (
          <Row label="Status">
            <span className="inline-flex items-center gap-1 font-medium">
              <AlertTriangle aria-hidden className={cn('size-3.5', badge?.tone === 'error' ? 'text-destructive' : 'text-warning')} />
              {statusLabel}
            </span>
            {failure && <span className="block">{failure}</span>}
          </Row>
        )}
      </dl>

      {settings.length > 0 && (
        <section className="space-y-1.5">
          <h3 className="text-muted-foreground text-2xs font-medium uppercase tracking-wide">Settings</h3>
          <ul aria-label="Settings" className="space-y-1">
            {settings.map((s) => (
              <li key={s.label} className="grid grid-cols-[6.5rem_1fr] gap-2">
                <span className="text-muted-foreground">{s.label}</span>
                <span className="min-w-0 break-words">{s.value}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {loras.length > 0 && (
        <section className="space-y-1.5">
          <h3 className="text-muted-foreground text-2xs font-medium uppercase tracking-wide">LoRAs</h3>
          <ul aria-label="LoRAs" className="space-y-1">
            {loras.map((l, i) => (
              <li key={`${l.name}-${i}`} className="grid grid-cols-[1fr_auto] gap-2">
                <span className="min-w-0 break-words">{l.name}</span>
                <span className="text-muted-foreground tabular-nums">{l.strength ?? ''}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {prompt && (
        <section className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-muted-foreground text-2xs font-medium uppercase tracking-wide">Prompt</h3>
            <CopyPromptButton name={name} prompt={prompt} className="size-7" />
          </div>
          <p data-testid="viewer-prompt" className="whitespace-pre-wrap break-words leading-relaxed">{prompt}</p>
        </section>
      )}

      {references.length > 0 && (
        <section className="space-y-1.5">
          <h3 className="text-muted-foreground text-2xs font-medium uppercase tracking-wide">References</h3>
          <ReferenceThumbs references={references} itemClassName="size-14" />
        </section>
      )}
    </div>
  )
}
