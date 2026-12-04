'use client'

/**
 * For a Prompt Writer: the downstream blocks that read its text output and
 * belong to one of the two consumer families — ledger generation blocks and
 * Remote ComfyUI — each with the two facts it would use (duration, aspect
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
import { fetchWorkflows } from '@/lib/remote-comfyui/api'
import type { WorkflowList } from '@/lib/remote-comfyui/types'
import type { Resource } from '@/lib/resource'
import { useResource } from '@/lib/resource'
import { computeLedgerFacts, computeRemoteFacts, type ContextConsumer, type DownstreamFacts, type LedgerSelection } from './downstream-context'

const REMOTE_TYPE = 'remoteComfyui'
const LEDGER_FIELDS = ['provider', 'model', 'params'] as const
const REMOTE_FIELDS = ['workflow_id', 'settings'] as const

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
      .filter((c) => generationBlockConfig(c.type) !== null || c.type === REMOTE_TYPE)
      .map(({ blockId: id, type, label }) => ({ blockId: id, type, label })),
    [getConsumers, blockId],
  )
  // Each consumer's saved values, in the key order below, so a change re-renders this hook.
  const keys = useMemo(
    () => consumers.flatMap((c) => (
      c.type === REMOTE_TYPE
        ? REMOTE_FIELDS.map((f) => `block_${c.blockId}_${f}`)
        : LEDGER_FIELDS.map((f) => `block_${c.blockId}_${f}`)
    )),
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
      const stored: LedgerSelection = {
        provider: asString(values[offset]),
        model: asString(values[offset + 1]),
        params: (values[offset + 2] as LedgerSelection['params']) ?? null,
      }
      offset += LEDGER_FIELDS.length
      if (catalog) facts.push(computeLedgerFacts(catalog, consumer, stored))
    }
    return { consumers: facts, loading, workflows: hasRemote ? resource : null }
  }, [catalog, consumers, values, workflows, hasRemote])
}