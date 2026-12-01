'use client'

import { useEffect, useRef, useState } from 'react'
import { MentionTextarea } from '@/components/byok/mention-textarea'
import { ReferenceBadges, useMentionInsert } from '@/components/byok/reference-badges'
import { BlockField } from '@/components/pipeline/block-field'
import { PromptLibraryButton } from '@/components/prompt-library/prompt-library-button'
import { Switch } from '@/components/ui/switch'
import type { ReferenceBadge } from '@/lib/byok/mentions'
import { initialSeenSource, nextUpstreamChoice } from '@/lib/byok/upstream-prompt-choice'
import { toText } from '@/lib/pipeline/block-utils'
import { useOptionalPipeline } from '@/lib/pipeline/pipeline-context'
import type { BlockComponentProps } from '@/lib/pipeline/registry'
import { useSessionState } from '@/lib/use-session-state'
import { FieldError } from './field-error'

/** The block's own prompt, and the same upstream switch as the generation blocks (`use-generation-block.ts`). */
export function usePrompt({ blockId, inputs, hasUpstreamProducer }: BlockComponentProps) {
  const choiceKey = `block_${blockId}_use_upstream_prompt`
  const [hadStoredChoice] = useState(() => {
    try {
      return sessionStorage.getItem(choiceKey) !== null
    } catch {
      return true
    }
  })
  const [own, setOwn] = useSessionState(`block_${blockId}_prompt`, '')
  const [useUpstream, setUseUpstream] = useSessionState(choiceKey, false)

  const hasUpstream = Boolean(hasUpstreamProducer?.('text')) || Boolean(toText(inputs.text).trim())
  const seen = useRef(initialSeenSource(hadStoredChoice, hasUpstream))
  useEffect(() => {
    const had = seen.current
    if (had === hasUpstream) return
    seen.current = hasUpstream
    setUseUpstream((current) => nextUpstreamChoice(current, had, hasUpstream))
  }, [hasUpstream, setUseUpstream])

  const fromUpstream = useUpstream && hasUpstream
  return {
    own,
    setOwn,
    useUpstream,
    setUseUpstream,
    hasUpstream,
    /** The prompt comes from a block before this one. */
    fromUpstream,
    /** The prompt for the inputs a run gets. */
    read: (fresh: Record<string, unknown>) => (
      useUpstream && (hasUpstream || toText(fresh.text).trim()) ? toText(fresh.text) : own
    ),
  }
}

export type PromptHandle = ReturnType<typeof usePrompt>

/** The prompt, with the block's other inputs as badges. A badge adds its name to the block's own prompt. */
export function PromptField({ blockId, prompt, badges, error }: {
  blockId: string
  prompt: PromptHandle
  badges: readonly ReferenceBadge[]
  error: string | null
}) {
  const pipeline = useOptionalPipeline()
  const { area, insert, onFocus } = useMentionInsert(prompt.own, prompt.setOwn)
  const id = `${blockId}-prompt`
  const errorId = `${id}-error`
  const upstreamSwitch = (
    <Switch
      size="sm"
      aria-label="Use the upstream prompt"
      checked={prompt.useUpstream}
      onCheckedChange={prompt.setUseUpstream}
    />
  )

  if (prompt.fromUpstream) {
    const source = (pipeline?.getPortSources(blockId, 'text') ?? [])
      .map((p) => `${p.blockIndex + 1} · ${p.blockLabel}`).join(', ')
    return (
      <BlockField label="Prompt">
        <ReferenceBadges badges={badges} />
        <div className="text-2xs flex min-w-0 items-center justify-between gap-2">
          <span className="text-muted-foreground min-w-0 truncate">Uses the prompt from {source || 'the upstream block'}</span>
          {upstreamSwitch}
        </div>
        <FieldError id={errorId} message={error} />
      </BlockField>
    )
  }
  return (
    <BlockField
      label="Prompt"
      htmlFor={id}
      action={<PromptLibraryButton type="generation" value={prompt.own} onChange={prompt.setOwn} />}
    >
      {prompt.hasUpstream && (
        <label className="text-2xs flex items-center justify-between gap-2">
          Use the upstream prompt
          {upstreamSwitch}
        </label>
      )}
      <ReferenceBadges badges={badges} onInsert={insert} />
      <MentionTextarea
        ref={area}
        id={id}
        mentions={badges}
        onFocus={onFocus}
        value={prompt.own}
        onChange={(e) => prompt.setOwn(e.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        className="min-h-20 text-xs"
      />
      <FieldError id={errorId} message={error} />
    </BlockField>
  )
}
