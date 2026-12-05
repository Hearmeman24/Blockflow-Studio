'use client'

/**
 * The reference files a run was made with, as small square thumbnails: an
 * image, a video's first frame, or a note icon for audio. With `limit`, the
 * first `limit` are shown and the next one sits under a dark scrim with
 * "+N", a button that shows them all (`onMore`, the Artifacts viewer).
 */
import { Music } from 'lucide-react'
import { MediaThumb } from '@/components/byok/media-thumb'
import { Button } from '@/components/ui/button'
import type { SentReference } from '@/lib/sent-details'
import { cn } from '@/lib/utils'

export interface ReferenceThumbsProps {
  references: readonly SentReference[]
  /** Show this many, then a "+N" tile; all when omitted. */
  limit?: number
  onMore?: () => void
  /** Size of each tile (a size-* class). */
  itemClassName: string
  /** Names the run, for the "+N" button's accessible name. */
  name?: string
}

function Thumb({ reference }: { reference: SentReference }) {
  return reference.kind === 'audio'
    ? <MediaThumb kind="image" label={reference.label} placeholder={<Music className="size-4" />} />
    : <MediaThumb kind={reference.kind} src={reference.url} label={reference.label} />
}

export function ReferenceThumbs({ references, limit, onMore, itemClassName, name }: ReferenceThumbsProps) {
  const shown = limit === undefined ? references : references.slice(0, limit)
  const more = references.length - shown.length
  const next = more > 0 ? references[shown.length] : undefined
  return (
    <ul aria-label="References" className="flex flex-wrap gap-1">
      {shown.map((r, i) => (
        <li key={`${r.url}-${i}`} title={r.label} className={cn('bg-muted overflow-hidden rounded-md', itemClassName)}>
          <Thumb reference={r} />
        </li>
      ))}
      {next && (
        <li className={cn('bg-muted relative overflow-hidden rounded-md', itemClassName)}>
          <Thumb reference={next} />
          <Button
            type="button"
            variant="ghost"
            aria-label={`Show all ${references.length} references${name ? ` for ${name}` : ''}`}
            onClick={(e) => { e.stopPropagation(); onMore?.() }}
            className="bg-background/70 hover:bg-background/60 text-foreground absolute inset-0 size-full rounded-none p-0 text-2xs font-medium tabular-nums"
          >
            +{more}
          </Button>
        </li>
      )}
    </ul>
  )
}
