'use client'

/**
 * The shared upstream prompt piece: a block's own prompt, and the "Use the
 * upstream prompt" switch that follows the wiring. Any block with a text
 * input uses this instead of its own copy; `PromptField`
 * (`components/pipeline/pieces/prompt-field.tsx`) is its view.
 *
 * Saved per block (list both in the block's `configKeys`):
 *   prompt               the block's own prompt
 *   use_upstream_prompt  the switch
 *
 * Has a source: inside a pipeline, the producers the text port actually
 * reads (`getPortSources`, which respects the port's source mode); outside
 * one, any upstream text producer (`hasUpstreamProducer`). Text already
 * delivered on the port also counts. The switch follows the source's edges
 * (`nextUpstreamChoice`): on when a source appears, off when it goes, and a
 * choice made in between is kept, across reloads and in saved flows.
 */
import { useEffect, useRef, useState } from 'react'
import { initialSeenSource, nextUpstreamChoice } from '@/lib/byok/upstream-prompt-choice'
import { toText } from '@/lib/pipeline/block-utils'
import { useOptionalPipeline } from '@/lib/pipeline/pipeline-context'
import { PORT_TEXT, type BlockComponentProps } from '@/lib/pipeline/registry'
import { useSessionState } from '@/lib/use-session-state'

export const UPSTREAM_PROMPT_CONFIG_KEYS = ['prompt', 'use_upstream_prompt'] as const

export interface UpstreamPromptOptions {
  /** The block's text input port. Default `text`. */
  port?: string
  /** False: the block never takes its prompt from upstream (no switch). Default true. */
  accepts?: boolean
  /** The own prompt before anything is stored. Default ''. */
  initialOwn?: string
}

/** The prompt a run uses for the inputs it was given. */
export interface ReadPrompt {
  /** The upstream text (trimmed), or the block's own prompt as stored. */
  text: string
  fromUpstream: boolean
}

export function useUpstreamPrompt(
  { blockId, inputs, hasUpstreamProducer }: Pick<BlockComponentProps, 'blockId' | 'inputs' | 'hasUpstreamProducer'>,
  { port = 'text', accepts = true, initialOwn = '' }: UpstreamPromptOptions = {},
) {
  const key = (name: string) => `block_${blockId}_${name}`
  const pipeline = useOptionalPipeline()
  // Was a choice stored before this block mounted (a reload, a loaded flow)?
  // Read in the first render: useSessionState writes its value in an effect.
  const [hadStoredChoice] = useState(() => {
    try {
      return sessionStorage.getItem(key('use_upstream_prompt')) !== null
    } catch {
      return true
    }
  })
  const [own, setOwn] = useSessionState<string>(key('prompt'), initialOwn)
  const [useUpstream, setUseUpstream] = useSessionState<boolean>(key('use_upstream_prompt'), false)

  const sources = pipeline?.getPortSources(blockId, port) ?? []
  const wired = pipeline ? sources.length > 0 : Boolean(hasUpstreamProducer?.(PORT_TEXT))
  const hasUpstream = accepts && (wired || Boolean(toText(inputs[port]).trim()))

  const seen = useRef(initialSeenSource(hadStoredChoice, hasUpstream))
  useEffect(() => {
    const had = seen.current
    if (had === hasUpstream) return
    seen.current = hasUpstream
    setUseUpstream((current) => nextUpstreamChoice(current, had, hasUpstream))
  }, [hasUpstream, setUseUpstream])

  /** Where the prompt comes from, e.g. "1 · Prompt Writer"; null without a resolved source. */
  const sourceLabel = sources.length > 0
    ? sources.map((p) => `${p.blockIndex + 1} · ${p.blockLabel}`).join(', ')
    : null

  return {
    own,
    setOwn,
    useUpstream,
    setUseUpstream,
    /** A source is wired (or text arrived) and the block accepts one: the switch is shown. */
    hasUpstream,
    /** The prompt comes from a block before this one. */
    fromUpstream: useUpstream && hasUpstream,
    sourceLabel,
    read: (fresh: Record<string, unknown>): ReadPrompt => (
      accepts && useUpstream && (wired || toText(fresh[port]).trim())
        ? { text: toText(fresh[port]).trim(), fromUpstream: true }
        : { text: own, fromUpstream: false }
    ),
  }
}

export type UpstreamPrompt = ReturnType<typeof useUpstreamPrompt>

/**
 * Why an upstream prompt can't be sent, naming the block it came from, or
 * null. `where` names the model, e.g. "Seedream 5 Pro on Kie".
 */
export function upstreamPromptIssue(
  text: string,
  { source, required, maxLength, where }: { source: string | null; required: boolean; maxLength: number | null; where: string },
): string | null {
  const from = source ? `"${source}"` : 'the upstream block'
  if (!text && required) {
    return `The prompt from ${from} is empty. Check that block, or turn off "Use the upstream prompt" and write one here.`
  }
  if (maxLength !== null && text.length > maxLength) {
    return `The prompt from ${from} is ${text.length.toLocaleString('en-US')} characters; ${where} takes up to ${maxLength.toLocaleString('en-US')}. `
      + 'Shorten it in that block, or turn off "Use the upstream prompt".'
  }
  return null
}
