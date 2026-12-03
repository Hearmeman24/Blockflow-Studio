'use client'

/**
 * The shared "No output block" warning: a block whose media output nothing
 * reads gets a header warning with one action that adds the matching viewer
 * right after it. Never blocks a run. The block puts the result into its
 * `useHeaderWarnings` list next to its own warnings.
 */
import { useCallback } from 'react'
import { article } from '@/lib/byok/generation-blocks'
import { useOptionalPipeline } from '@/lib/pipeline/pipeline-context'
import type { BlockWarning } from '@/lib/pipeline/registry'

export type OutputMediaKind = 'image' | 'video' | 'audio'

/** The viewer block that shows each media kind. */
export const VIEWER_FOR: Readonly<Record<OutputMediaKind, { type: string; label: string }>> = Object.freeze({
  image: { type: 'imageViewer', label: 'Image Viewer' },
  video: { type: 'videoViewer', label: 'Video Viewer' },
  audio: { type: 'audioViewer', label: 'Audio Viewer' },
})

/** The warning for `kind` (null while the block doesn't know its output yet), or null. */
export function useMissingOutputWarning(blockId: string, kind: OutputMediaKind | null): BlockWarning | null {
  const pipeline = useOptionalPipeline()
  const viewer = kind ? VIEWER_FOR[kind] : null
  const addViewer = useCallback(() => {
    if (viewer) pipeline?.insertBlockAdjacent(blockId, 'after', viewer.type)
  }, [pipeline, blockId, viewer])
  if (!pipeline || !kind || !viewer) return null
  if (pipeline.getDownstreamConsumers(blockId, kind).length > 0) return null
  return {
    id: 'missing-output',
    message: `No output block. Add ${article(viewer.label)} ${viewer.label} after this block to see the result.`,
    action: { label: `Add ${viewer.label}`, onClick: addViewer },
  }
}
