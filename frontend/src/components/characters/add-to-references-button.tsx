'use client'

/**
 * On a run made with a character, an icon button whose menu adds the run's
 * image to that character's references, or puts it in place of one of the
 * character's images (the face stays the face). Shown only when the run's
 * primary output is an image. The menu renders in a portal, so its clicks are
 * kept from reaching the tile, which would open the viewer.
 */
import { useMemo, type SyntheticEvent } from 'react'
import { toast } from 'sonner'
import { ImagePlus, Loader2, Star } from 'lucide-react'
import { ChipTooltip } from '@/components/chip-tooltip'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { findPrimaryArtifact, mediaUrls } from '@/lib/artifacts/run-media'
import { probeMedia } from '@/lib/byok/probe-media'
import { addToReferences, fetchImageFile, type ReferenceActions } from '@/lib/characters/add-to-references'
import { mediaOfKind } from '@/lib/characters/use-characters'
import type { Character, CharacterMedia } from '@/lib/characters/types'
import { useMutation } from '@/lib/mutation'
import type { RunEntry } from '@/lib/types'

const stop = (e: SyntheticEvent) => e.stopPropagation()

export function AddToReferencesButton({ run, character, actions, className }: {
  run: RunEntry
  character: Character
  actions: ReferenceActions
  className?: string
}) {
  const image = useMemo(() => {
    const primary = findPrimaryArtifact(run.block_results ?? [])
    return primary?.kind === 'image' ? mediaUrls(primary.kind, primary.value)[0] : undefined
  }, [run.block_results])
  const mutation = useMutation(async (replace: CharacterMedia | null) => {
    const file = await fetchImageFile(image!)
    const meta = await probeMedia(file, 'image')
    return addToReferences(character, file, meta, actions, replace?.id ?? null)
  })
  if (!image) return null

  const name = run.name || 'Run'
  const owner = `${character.name}’s references`
  const images = mediaOfKind(character, 'image')
  const pending = mutation.pending

  const save = async (replace: CharacterMedia | null) => {
    const result = await mutation.run(replace)
    if (result.status === 'done') toast.success(replace ? `Replaced ${replace.label} in ${owner}.` : `Added to ${owner}.`)
    else if (result.status === 'failed') toast.error(`Could not add it to ${owner}: ${result.message}`)
  }

  return (
    <DropdownMenu modal={false}>
      <ChipTooltip tip="Add to references" side="top">
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Add ${name} to references`}
            aria-busy={pending}
            disabled={pending}
            onClick={stop}
            className={className}
          >
            {pending
              ? <Loader2 aria-hidden className="size-3.5 animate-spin motion-reduce:animate-none" />
              : <ImagePlus aria-hidden className="size-3.5" />}
          </Button>
        </DropdownMenuTrigger>
      </ChipTooltip>
      <DropdownMenuContent side="top" align="start" className="w-64" onClick={stop} onKeyDown={stop} onPointerDown={stop}>
        <DropdownMenuItem onSelect={() => void save(null)}>
          <ImagePlus aria-hidden />
          Add to references
        </DropdownMenuItem>
        {images.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-muted-foreground text-2xs font-normal">Or replace one</DropdownMenuLabel>
            {images.map((m) => {
              const face = m.id === character.default_face_id
              return (
                <DropdownMenuItem
                  key={m.id}
                  aria-label={`Replace ${m.label}${face ? ' (the face)' : ''}`}
                  onSelect={() => void save(m)}
                  className="text-xs"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={m.local} alt="" loading="lazy" className="bg-muted aspect-[3/4] h-10 shrink-0 rounded object-cover" />
                  <span className="min-w-0 flex-1 truncate">{m.label}</span>
                  {face && <Star aria-hidden className="text-warning size-3 fill-current" />}
                </DropdownMenuItem>
              )
            })}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
