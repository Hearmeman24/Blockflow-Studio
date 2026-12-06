'use client'

/**
 * The Prompt Writer's consumer picker: shown only when more than one downstream
 * block reads its text, because the tokens and the badges resolve against one
 * consumer and nothing is picked for the user. One consumer (or none) needs no
 * row at all — the badges above the prompt are the whole feature then.
 */
import { useId } from 'react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { CHIP_CLASS } from '@/lib/chips'
import type { DownstreamFacts } from '@/lib/prompt-writer/downstream-context'

interface DownstreamConsumerPickerProps {
  consumers: readonly DownstreamFacts[]
  /** The picked consumer's block id, or null until the user picks one. */
  pickedId: string | null
  onPick: (consumerId: string | null) => void
}

export function DownstreamConsumerPicker({ consumers, pickedId, onPick }: DownstreamConsumerPickerProps) {
  const labelId = useId()
  if (consumers.length < 2) return null
  return (
    <div
      role="group"
      aria-labelledby={labelId}
      className="flex min-w-0 flex-wrap items-center gap-1.5"
      data-testid="downstream-context"
    >
      <Label id={labelId} className="text-2xs">Downstream context</Label>
      {consumers.map((consumer) => (
        <Button
          key={consumer.blockId}
          type="button"
          size="xs"
          variant={pickedId === consumer.blockId ? 'secondary' : 'outline'}
          aria-pressed={pickedId === consumer.blockId}
          className={CHIP_CLASS}
          onClick={() => onPick(consumer.blockId)}
        >
          {consumer.label}
        </Button>
      ))}
      {!pickedId && (
        <p className="text-muted-foreground text-3xs">Pick a downstream block.</p>
      )}
    </div>
  )
}