'use client'

/**
 * The Prompt Writer's "Downstream context" section: for the picked downstream
 * consumer (a ledger generation block or Remote ComfyUI), the two facts it
 * would use — duration and aspect ratio. One switch row per knob (off by
 * default; only switched-on facts enter the request); a knob the consumer
 * cannot provide is disabled with its reason. Inserting a token into the
 * prompt is the badge row above the prompt's job, not this section's.
 * Nothing is picked for the user: with several consumers they choose one;
 * with one, its knobs show directly.
 */
import { useId } from 'react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { SwitchRow } from '@/components/pipeline/pieces/switch-row'
import { CHIP_CLASS } from '@/lib/chips'
import {
  CONTEXT_KNOBS,
  CONTEXT_LABELS,
  knobDisplay,
  type ContextKnob,
  type DownstreamContextState,
  type DownstreamFacts,
} from '@/lib/prompt-writer/downstream-context'
import type { Resource } from '@/lib/resource'
import type { WorkflowList } from '@/lib/remote-comfyui/types'

interface DownstreamContextSectionProps {
  consumers: readonly DownstreamFacts[]
  /** True while the provider catalog loads and a ledger consumer exists. */
  loading: boolean
  /** The pod's read-only workflow list; null when no Remote ComfyUI consumer exists. */
  workflows: Resource<WorkflowList> | null
  context: DownstreamContextState
  onPick: (consumerId: string | null) => void
  onFact: (knob: ContextKnob, on: boolean) => void
}

export function DownstreamContextSection({ consumers, loading, workflows, context, onPick, onFact }: DownstreamContextSectionProps) {
  const labelId = useId()
  const multiple = consumers.length > 1
  const picked = context.consumer
    ? consumers.find((c) => c.blockId === context.consumer) ?? null
    : consumers.length === 1 ? consumers[0] : null
  // While the pod's workflow list loads, a remote consumer's rows are not decided yet.
  const listingLoading = picked?.family === 'remoteComfyui' && workflows?.kind === 'loading'

  return (
    <div role="group" aria-labelledby={labelId} className="space-y-1.5" data-testid="downstream-context">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Label id={labelId} className="text-2xs">Downstream context</Label>
        {multiple && consumers.map((consumer) => (
          <Button
            key={consumer.blockId}
            type="button"
            size="xs"
            variant={picked?.blockId === consumer.blockId ? 'secondary' : 'outline'}
            aria-pressed={picked?.blockId === consumer.blockId}
            className={CHIP_CLASS}
            onClick={() => onPick(consumer.blockId)}
          >
            {consumer.label}
          </Button>
        ))}
      </div>

      {consumers.length === 0 && (
        <p className="text-muted-foreground text-3xs">No downstream generation block.</p>
      )}

      {consumers.length > 0 && loading && <Skeleton className="h-4 w-full" />}

      {multiple && !picked && consumers.length > 0 && !loading && (
        <p className="text-muted-foreground text-3xs">Pick a downstream block.</p>
      )}

      {picked && !loading && (listingLoading ? (
        <Skeleton className="h-4 w-full" />
      ) : (
        <div className="space-y-1.5">
          {CONTEXT_KNOBS.map((knob) => {
            const state = picked.knobs[knob]
            return state.available ? (
              <SwitchRow
                key={knob}
                label={`${CONTEXT_LABELS[knob]} · ${knobDisplay(knob, state)}`}
                checked={context.facts[knob]}
                onCheckedChange={(on) => onFact(knob, on)}
              />
            ) : (
              <SwitchRow
                key={knob}
                label={CONTEXT_LABELS[knob]}
                checked={false}
                onCheckedChange={() => undefined}
                disabled
                hint={state.reason ?? undefined}
              />
            )
          })}
        </div>
      ))}
    </div>
  )
}