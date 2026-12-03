'use client'

/**
 * The view of the shared upstream prompt piece (`useUpstreamPrompt`): the
 * block's own prompt with mention badges and the prompt library, or, while
 * the switch is on, "Uses the prompt from N · X". A block passes its badges
 * and anything extra around the field; it never builds its own prompt box.
 */
import type { ReactNode } from 'react'
import { MentionTextarea } from '@/components/byok/mention-textarea'
import { ReferenceBadges, useMentionInsert } from '@/components/byok/reference-badges'
import { BlockField } from '@/components/pipeline/block-field'
import { PromptLibraryButton } from '@/components/prompt-library/prompt-library-button'
import { Switch } from '@/components/ui/switch'
import { SwitchRow } from './switch-row'
import type { ReferenceBadge } from '@/lib/byok/mentions'
import type { UpstreamPrompt } from '@/lib/pipeline/pieces/use-upstream-prompt'

export interface PromptFieldProps {
  blockId: string
  prompt: UpstreamPrompt
  label: string
  badges: readonly ReferenceBadge[]
  placeholder?: string
  /** Marks the prompt box invalid (too long, refused by a check). */
  invalid?: boolean
  /** The id of the element that explains `invalid`. */
  describedBy?: string
  /** Shown before the prompt library button, e.g. "Reset to default". */
  action?: ReactNode
  /** Under the box, e.g. a character counter. */
  hint?: string
  /** Show the badges (without inserting) while the prompt comes from upstream. */
  upstreamBadges?: boolean
  /** After the field in both views, e.g. an inline error. */
  footer?: ReactNode
}

export function PromptField({
  blockId, prompt, label, badges, placeholder, invalid, describedBy, action, hint, upstreamBadges, footer,
}: PromptFieldProps) {
  // Per block: a label's `for` is document-wide and several blocks share a canvas.
  const id = `${blockId}-prompt`
  const { area, insert, onFocus } = useMentionInsert(prompt.own, prompt.setOwn)
  const upstreamSwitch = (
    <Switch size="sm" aria-label="Use the upstream prompt" checked={prompt.useUpstream} onCheckedChange={prompt.setUseUpstream} />
  )

  // The prompt comes from upstream: no box, library or counter; the written
  // prompt shows in the upstream block. The own prompt stays in state.
  if (prompt.fromUpstream) {
    return (
      <BlockField label={label}>
        {upstreamBadges && <ReferenceBadges badges={badges} />}
        <div className="text-2xs flex min-w-0 items-center justify-between gap-2" data-testid="upstream-prompt-source">
          <span className="text-muted-foreground min-w-0 truncate">
            Uses the prompt from {prompt.sourceLabel ?? 'the upstream block'}
          </span>
          {upstreamSwitch}
        </div>
        {footer}
      </BlockField>
    )
  }

  return (
    <BlockField
      label={label}
      htmlFor={id}
      action={(
        <div className="flex items-center gap-2">
          {action}
          <PromptLibraryButton type="generation" value={prompt.own} onChange={prompt.setOwn} />
        </div>
      )}
      hint={hint}
    >
      {prompt.hasUpstream && (
        <SwitchRow label="Use the upstream prompt" checked={prompt.useUpstream} onCheckedChange={prompt.setUseUpstream} />
      )}
      <ReferenceBadges badges={badges} onInsert={insert} />
      <MentionTextarea
        ref={area}
        id={id}
        value={prompt.own}
        mentions={badges}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        onFocus={onFocus}
        onChange={(e) => prompt.setOwn(e.target.value)}
        placeholder={placeholder}
        className="min-h-20 resize-y text-xs"
      />
      {footer}
    </BlockField>
  )
}
