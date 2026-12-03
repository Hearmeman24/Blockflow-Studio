/** Turns the Omni Reference Loader before the block off or on for the workflow the user chose. */
import { toast } from 'sonner'
import type { usePipeline } from '@/lib/pipeline/pipeline-context'
import { findBlockById, findBlockInTree } from '@/lib/pipeline/tree-utils'
import type { RemoteWorkflow } from './types'

const OMNI_LOADER = 'omniReferenceLoader'
const KINDS = ['image', 'video', 'audio'] as const

/** Only for a choice the user makes: opening a flow changes nothing. */
export function matchOmniLoader(
  pipeline: ReturnType<typeof usePipeline>,
  blockId: string,
  workflow: RemoteWorkflow,
): void {
  if (pipeline.isRunning) return
  const { blocks } = pipeline.pipeline

  if (workflow.inputs.some((input) => input.max > 1)) {
    const found = findBlockInTree(blocks, blockId)
    const previous = found?.chain[found.index - 1]
    if (previous?.type !== OMNI_LOADER || !previous.disabled) return
    pipeline.toggleBlockDisabled(previous.id)
    toast.info('Omni Reference Loader is back on: this workflow uses it.')
    return
  }

  const sources = new Set(KINDS.flatMap((kind) => pipeline.getPortSources(blockId, kind).map((source) => source.blockId)))
  const unused = [...sources].filter((id) => {
    const block = findBlockById(blocks, id)
    // Turning a block off also turns off its branches, which may hold this block.
    return block?.type === OMNI_LOADER && !block.branches?.length
      && KINDS.every((kind) => pipeline.getDownstreamConsumers(id, kind).every((consumer) => consumer.blockId === blockId))
  })
  if (unused.length === 0) return
  unused.forEach(pipeline.toggleBlockDisabled)
  toast.info("Omni Reference Loader is turned off: this workflow doesn't use it.")
}
