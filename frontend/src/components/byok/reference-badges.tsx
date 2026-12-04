'use client'

/**
 * The files a block receives, as badges above its prompt, and the hook that
 * puts a badge's mention at the prompt's caret. Used by the generation blocks
 * and Remote ComfyUI, and by the Prompt Writer for its in-prompt variable
 * tokens. A badge without a mention, or in a row without `onInsert`, only
 * shows its file.
 */
import { useEffect, useRef } from 'react'
import { Braces, Film, Image as ImageIcon, Music } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { BADGE_CHIP, VARIABLE_CHIP } from '@/lib/chips'
import { kindAccent } from '@/lib/byok/kind-accent'
import { insertMention, type MentionKind, type ReferenceBadge } from '@/lib/byok/mentions'
import { cn } from '@/lib/utils'

export function ReferenceBadges({ badges, onInsert }: {
  badges: readonly ReferenceBadge[]
  onInsert?: (mention: string) => void
}) {
  if (badges.length === 0) return null
  return (
    <div
      role="group"
      aria-label={onInsert ? 'Insert a reference' : 'Inputs'}
      className="flex min-w-0 flex-wrap gap-1"
      data-testid="reference-badges"
    >
      {badges.map((badge) => (onInsert && badge.text ? (
        <Button
          key={badge.key}
          type="button"
          variant="outline"
          size="xs"
          title={badge.text}
          aria-label={badge.kind === 'variable' ? `Insert ${badge.text} in the prompt` : `Insert reference to ${badge.label}`}
          onClick={() => onInsert(badge.text)}
          className={BADGE_CHIP}
        >
          <BadgeContent badge={badge} />
        </Button>
      ) : (
        <span key={badge.key} className={cn('border-border inline-flex items-center border', BADGE_CHIP)}>
          <BadgeContent badge={badge} />
        </span>
      )))}
    </div>
  )
}

function BadgeContent({ badge }: { badge: ReferenceBadge }) {
  return (
    <>
      {badge.thumbnail && badge.kind === 'image' ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={badge.thumbnail} alt="" className="size-5 rounded-full object-cover" />
      ) : (
        <span
          aria-hidden
          className={cn('flex size-5 items-center justify-center rounded-full', badge.kind === 'variable' ? VARIABLE_CHIP : kindAccent(badge.kind).chip)}
        >
          <BadgeIcon kind={badge.kind} />
        </span>
      )}
      {badge.label}
    </>
  )
}

function BadgeIcon({ kind }: { kind: MentionKind }) {
  const Icon = kind === 'video' ? Film : kind === 'audio' ? Music : kind === 'variable' ? Braces : ImageIcon
  return <Icon className="size-3" />
}

/** `insert` puts a mention at the caret of the prompt textarea that takes `area` and `onFocus`. */
export function useMentionInsert(value: string, setValue: (value: string) => void) {
  const area = useRef<HTMLTextAreaElement>(null)
  const focusedOnce = useRef(false)
  const pendingCaret = useRef<number | null>(null)

  // Put the caret after the inserted text once the new prompt has rendered.
  useEffect(() => {
    const caret = pendingCaret.current
    if (caret === null || !area.current) return
    pendingCaret.current = null
    area.current.focus()
    area.current.setSelectionRange(caret, caret)
  }, [value])

  const insert = (mention: string) => {
    const el = area.current
    const result = insertMention(value, el?.selectionStart ?? value.length, el?.selectionEnd ?? value.length, mention, focusedOnce.current)
    pendingCaret.current = result.caret
    focusedOnce.current = true
    setValue(result.value)
  }
  const onFocus = () => { focusedOnce.current = true }
  return { area, insert, onFocus }
}