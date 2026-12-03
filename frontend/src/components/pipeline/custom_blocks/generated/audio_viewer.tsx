// AUTO-GENERATED. DO NOT EDIT.
// Source: custom_blocks/audio_viewer/frontend.block.tsx
'use client'

import {
  type BlockDef,
  type BlockComponentProps,
} from '@/lib/pipeline/registry'
import { usePipeline } from '@/lib/pipeline/pipeline-context'
import { audioUrls } from '@/lib/media-ref'
import { useViewerHistory } from '@/lib/use-viewer-history'
import { MediaViewer } from '@/components/pipeline/media-viewer'
import { useOutputMeta } from '@/components/byok/output-cost'

const PORT_AUDIO = 'audio'

function AudioViewerBlock({ blockId, inputs }: BlockComponentProps) {
  const { blockStates, isLooping } = usePipeline()
  // Display URLs accept both audio refs (Audio Loader) and bare strings.
  const currentUrls = audioUrls.toDisplayUrls(inputs.audio)
  const metaByUrl = useOutputMeta([inputs.audio, blockStates.get(blockId)?.outputs.audio])
  const viewer = useViewerHistory(currentUrls)
  const isStale = !isLooping && currentUrls.length === 0 && viewer.history.length > 0

  return <MediaViewer kind="audio" viewer={viewer} metaByUrl={metaByUrl} stale={isStale} />
}

export const blockDef: BlockDef = {
  type: 'audioViewer',
  label: 'Audio Viewer',
  description: 'View audio outputs inline and pass them downstream.',
  size: 'md',
  role: 'loader',
  canStart: false,
  inputs: [
    { name: 'audio', kind: PORT_AUDIO, required: true },
  ],
  outputs: [{ name: 'audio', kind: PORT_AUDIO }],
  forwards: [{ fromInput: 'audio', toOutput: 'audio', when: 'if_present' }],
  suggestedDownstream: [],
  configKeys: [],
  component: AudioViewerBlock,
}

