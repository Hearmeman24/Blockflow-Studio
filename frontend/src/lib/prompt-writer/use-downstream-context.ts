'use client'

/**
 * For a Prompt Writer: the downstream blocks that read its text output and
 * belong to one of the three consumer families — ledger generation blocks,
 * Remote ComfyUI, and blocks that declare their facts with `contextFacts` on
 * their BlockDef — each with the two facts it would use (duration, aspect
 * ratio). Follows the pipeline's own source resolution (closest / all /
 * custom, branches, disabled blocks) and re-renders when a consumer's saved
 * values change, because those are read from the consumer's `useSessionState`
 * keys. Mirrors `lib/byok/use-downstream-limits.ts`.
 *
 * The Remote ComfyUI workflow list is read once, read-only, only when such a
 * consumer exists; when it cannot be read the knobs are unavailable with the
 * reason, never guessed.
 */
import { useMemo } from 'react'
import { useOptionalPipeline } from '@/lib/pipeline/pipeline-context'
import { useSessionValues } from '@/lib/use-session-state'
import { useProviderCatalog } from '@/lib/byok/use-provider-catalog'
import { generationBlockConfig } from '@/lib/byok/generation-blocks'
import { getBlockDef } from '@/lib/pipeline/registry'
import { fetchWorkflows } from '@/lib/remote-comfyui/api'
import type { WorkflowList } from '@/lib/remote-comfyui/types'
import type { Resource } from '@/lib/resource'
import { useResource } from '@/lib/resource'
import { computeDeclaredFacts, computeLedgerFacts, computeRemoteFacts, type ContextConsumer, type DownstreamFacts, type LedgerSelection } from './downstream-context'

const REMOTE_TYPE = 'remoteComfyui'
const LEDGER_FIELDS = ['provider', 'model', 'params'] as const
const REMOTE_FIELDS = ['workflow_id', 'settings'] as const

/**
 * Which adapter reads a consumer's facts; null when the block is not a
 * downstream-context consumer. The ledger and Remote ComfyUI families come
 * first: a block in either is never read through its `contextFacts`.
 */
function familyOf(type: string): 'generation' | 'remoteComfyui' | 'declared' | null {
  if (generationBlockConfig(type) !== null) return 'generation'
  if (type === REMOTE_TYPE) return 'remoteComfyui'
  return getBlockDef(type)?.contextFacts ? 'declared' : null
}

/** The config-key suffixes a declared consumer stores its facts under, in order. */
function declaredKeys(type: string): string[] {
  const facts = getBlockDef(type)?.contextFacts
  if (!facts) return []
  const keys: string[] = []
  for (const fact of Object.values(facts)) {
    if (fact && !keys.includes(fact.key)) keys.push(fact.key)
  }
  return keys
}

export interface DownstreamContextState {
  /** One entry per consumer, in pipeline order. */
  consumers: DownstreamFacts[]
  /** True while the catalog loads and a ledger consumer exists. */
  loading: boolean
  /** The pod's read-only workflow list; null when no Remote ComfyUI consumer exists. */
  workflows: Resource<WorkflowList> | null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}

export function useDownstreamContext(blockId: string): DownstreamContextState {
  const pipeline = useOptionalPipeline()
  const getConsumers = pipeline?.getDownstreamConsumers
  const { catalog } = useProviderCatalog()

  const consumers = useMemo<ContextConsumer[]>(
    () => (getConsumers ? getConsumers(blockId, 'text') : [])
      .filter((c) => familyOf(c.type) !== null)
      .map(({ blockId: id, type, label }) => ({ blockId: id, type, label })),
    [getConsumers, blockId],
  )
  // Each consumer's saved values, in the key order below, so a change re-renders this hook.
  const keys = useMemo(
    () => consumers.flatMap((c) => {
      if (c.type === REMOTE_TYPE) return REMOTE_FIELDS.map((f) => `block_${c.blockId}_${f}`)
      if (generationBlockConfig(c.type) !== null) return LEDGER_FIELDS.map((f) => `block_${c.blockId}_${f}`)
      return declaredKeys(c.type).map((key) => `block_${c.blockId}_${key}`)
    }),
    [consumers],
  )
  const values = useSessionValues(keys)

  const hasRemote = consumers.some((c) => c.type === REMOTE_TYPE)
  const workflows = useResource((signal) => fetchWorkflows(signal), [hasRemote], { enabled: hasRemote })

  return useMemo(() => {
    if (consumers.length === 0) return { consumers: [], loading: false, workflows: null }
    const loading = !catalog && consumers.some((c) => generationBlockConfig(c.type) !== null)
    const resource = workflows.resource
    const list = resource.kind === 'ready' ? resource.data.workflows : null
    const facts: DownstreamFacts[] = []
    let offset = 0
    for (const consumer of consumers) {
      if (consumer.type === REMOTE_TYPE) {
        facts.push(computeRemoteFacts(
          consumer,
          { workflowId: asString(values[offset]), settings: values[offset + 1] },
          list,
        ))
        offset += REMOTE_FIELDS.length
        continue
      }
      if (generationBlockConfig(consumer.type) !== null) {
        const stored: LedgerSelection = {
          provider: asString(values[offset]),
          model: asString(values[offset + 1]),
          params: (values[offset + 2] as LedgerSelection['params']) ?? null,
        }
        offset += LEDGER_FIELDS.length
        if (catalog) facts.push(computeLedgerFacts(catalog, consumer, stored))
        continue
      }
      const declared = getBlockDef(consumer.type)?.contextFacts
      if (declared) {
        const storedKeys = declaredKeys(consumer.type)
        const stored: Record<string, unknown> = {}
        storedKeys.forEach((key, i) => { stored[key] = values[offset + i] })
        offset += storedKeys.length
        facts.push(computeDeclaredFacts(consumer, declared, stored))
      }
    }
    return { consumers: facts, loading, workflows: hasRemote ? resource : null }
  }, [catalog, consumers, values, workflows, hasRemote])
}