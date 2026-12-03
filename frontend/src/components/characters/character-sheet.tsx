'use client'

/**
 * The character's reference sheet: one of its own images, marked as the sheet,
 * and the box that makes one. It is a section of the References tab, next to
 * the Images, Videos and Audio sections - not a tab of its own.
 *
 * The box shows one thing at a time: the empty dashed tile, the quiet
 * generating preview while the job runs, or the finished sheet with the ways to
 * replace, open, download or unmark it. A failure is a line under the box, over
 * whatever sheet the character already had.
 */
import { useState } from 'react'
import { toast } from 'sonner'
import { BookmarkX, Images, RefreshCw, Sparkles, XCircle } from 'lucide-react'
import { AlertPanel } from '@/components/alert-panel'
import { MediaThumb } from '@/components/byok/media-thumb'
import { kindAccent } from '@/lib/byok/kind-accent'
import { KindHeading } from '@/components/byok/kind-heading'
import { DownloadButton } from '@/components/pipeline/download-button'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { getSheetPrompt } from '@/lib/characters/api'
import { sheetOf, sheetReferenceChoices } from '@/lib/characters/sheet'
import { sheetRetryLabel, sheetRunText, sheetTileFor, type SheetRun } from '@/lib/characters/sheet-state'
import { useCharacterSheet } from '@/lib/characters/use-character-sheet'
import { useMutation } from '@/lib/mutation'
import { useResource } from '@/lib/resource'
import type { Character } from '@/lib/characters/types'
import { cn } from '@/lib/utils'
import { SheetModal } from './sheet-modal'
import type { CharacterMediaActions } from './media-source'

/** The tile's box: the sheet is a portrait image, and the tile keeps its ratio at any width. */
const TILE = 'relative w-full max-w-[240px] overflow-hidden rounded-xl ring-1 ring-border/60'

/** The sheet box only ever stores a file and marks it, so that is all it asks for. */
export type SheetActions = Pick<CharacterMediaActions, 'update' | 'uploadMedia'>

export function CharacterSheet({ character, actions }: { character: Character; actions: SheetActions }) {
  const sheet = sheetOf(character)
  const { run, generate, retry, stop, dismiss } = useCharacterSheet(character.id, character.name, actions)
  const prompt = useResource(getSheetPrompt, [])
  const [open, setOpen] = useState(false)
  const remove = useMutation(() => actions.update(character.id, { sheet_id: null }))

  const images = sheetReferenceChoices(character)
  const busy = run.kind === 'running' || run.kind === 'saving'
  const tile = sheetTileFor(sheet !== null, run)

  const start = () => {
    if (prompt.resource.kind === 'error') prompt.retry()
    else setOpen(true)
  }

  return (
    <section aria-label="Character sheet" className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <KindHeading kind="image" title="Sheet" />
        <p className="text-muted-foreground text-2xs">
          One image of the character from several angles, made from its own images.
        </p>
      </div>

      <div className="flex min-w-0 flex-col items-start gap-2">
        {tile === 'generating' || tile === 'saving' ? (
          <GeneratingTile run={run} onStop={busy && run.kind === 'running' ? stop : undefined} />
        ) : tile === 'ready' && sheet ? (
          <div className="flex min-w-0 flex-col gap-2">
            <a
              href={sheet.local}
              target="_blank"
              rel="noreferrer"
              className={cn(TILE, 'bg-muted group aspect-[3/4] block')}
              title="Open the sheet full size"
            >
              <MediaThumb kind="image" src={sheet.local} label={`${character.name} reference sheet`} />
            </a>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <Button type="button" size="xs" variant="outline" onClick={() => setOpen(true)}>
                <RefreshCw aria-hidden />
                Replace sheet
              </Button>
              <DownloadButton url={sheet.local} iconOnly />
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={remove.pending}
                title="The image stays in Images; it is only no longer the sheet"
                onClick={() => {
                  void remove.run().then((result) => {
                    if (result.status === 'failed') toast.error(`Could not remove the sheet: ${result.message}`)
                    else toast.success('The sheet is now an ordinary image reference.')
                  })
                }}
              >
                <BookmarkX aria-hidden />
                Keep as image
              </Button>
            </div>
          </div>
        ) : (
          <Button
            type="button"
            variant="ghost"
            disabled={images.length === 0 || prompt.resource.kind === 'loading'}
            onClick={start}
            title={images.length === 0 ? 'Add an image reference first' : undefined}
            className={cn(
              // The same dashed tile as an image section's Add cell, because that is what this is.
              kindAccent('image').add,
              TILE,
              'flex h-auto aspect-[3/4] flex-col justify-center gap-1.5 border-2 border-dashed text-xs font-medium whitespace-normal ring-0',
            )}
          >
            <Images aria-hidden className="size-5" />
            {prompt.resource.kind === 'loading'
              ? 'Loading the sheet prompt…'
              : images.length === 0
                ? 'Add an image reference first'
                : 'Generate sheet'}
          </Button>
        )}

        {prompt.resource.kind === 'error' && (
          <p className="text-muted-foreground text-2xs">
            The sheet prompt could not be loaded.{' '}
            <Button type="button" size="xs" variant="link" className="h-auto p-0" onClick={prompt.retry}>
              Try again
            </Button>
          </p>
        )}
        {run.kind === 'failed' && (
          <div role="alert" className="w-full max-w-sm">
            <AlertPanel variant="error" icon={<XCircle aria-hidden className="size-3.5" />}>
              {run.error}
              <div className="flex items-center gap-1 pt-0.5">
                <Button type="button" size="xs" variant="ghost" onClick={retry}>
                  {sheetRetryLabel(run)}
                </Button>
                <Button type="button" size="xs" variant="ghost" onClick={dismiss}>
                  Dismiss
                </Button>
              </div>
            </AlertPanel>
          </div>
        )}
      </div>

      {open && prompt.resource.kind === 'ready' && (
        <SheetModal
          open
          onOpenChange={setOpen}
          character={character}
          prompt={prompt.resource.data}
          busy={busy}
          onGenerate={(request) => {
            generate(request)
            setOpen(false)
          }}
        />
      )}
    </section>
  )
}

/** The quiet in-place preview: the box breathes, the bar shows what the provider says. */
function GeneratingTile({ run, onStop }: { run: SheetRun; onStop?: () => void }) {
  const percent = run.kind === 'running' && run.progress !== null ? Math.round(run.progress * 100) : null
  return (
    <div
      data-testid="sheet-generating"
      className={cn(TILE, 'bg-muted aspect-[3/4] flex flex-col justify-end gap-2 overflow-hidden')}
      aria-busy="true"
    >
      <div
        aria-hidden
        className="from-border/40 via-background/70 absolute inset-0 bg-gradient-to-tr to-border/40 motion-safe:animate-pulse"
      />
      <div className="bg-background/70 relative flex flex-col gap-2 p-3 backdrop-blur-sm">
        <span aria-live="polite" className="flex items-center gap-1.5 text-2xs font-medium">
          <Sparkles aria-hidden className="size-3.5" />
          {sheetRunText(run)}
          {percent !== null && <span className="text-muted-foreground tabular-nums">{percent}%</span>}
        </span>
        <Progress value={percent ?? undefined} aria-label="Sheet generation progress" className="h-1" />
        {onStop && (
          <Button type="button" size="xs" variant="ghost" className="self-start px-0" onClick={onStop}>
            Stop
          </Button>
        )}
      </div>
    </div>
  )
}
