// AUTO-GENERATED. DO NOT EDIT.
// Source: custom_blocks/remote_comfyui/frontend.block.tsx
'use client'

import { REMOTE_COMFYUI_CONFIG_KEYS, RemoteComfyuiBlock } from '@/components/remote-comfyui/remote-comfyui-block'
import { PORT_AUDIO, PORT_IMAGE, PORT_TEXT, PORT_VIDEO, type BlockDef } from '@/lib/pipeline/registry'

export const blockDef: BlockDef = {
  type: 'remoteComfyui',
  label: 'Remote ComfyUI',
  description: 'Use a labelled workflow on your own ComfyUI pod on RunPod.',
  size: 'lg',
  role: 'video',
  canStart: true,
  // Hidden until it can run workflows.
  advanced: true,
  // No starterPrereqs: an inserted Image Loader would sit between an image
  // generation block and this one, and become its image source.
  suggestedUpstream: ['textToImage', 'uploadImageToTmpfiles', 'promptWriter'],
  suggestedDownstream: ['videoViewer', 'imageViewer'],
  inputs: [
    { name: 'text', kind: PORT_TEXT, required: false },
    { name: 'image', kind: PORT_IMAGE, required: false },
    { name: 'video', kind: PORT_VIDEO, required: false },
    { name: 'audio', kind: PORT_AUDIO, required: false },
  ],
  // The chosen workflow's kind is the active one (setOutputHint).
  outputs: [
    { name: 'image', kind: PORT_IMAGE },
    { name: 'video', kind: PORT_VIDEO },
  ],
  configKeys: [...REMOTE_COMFYUI_CONFIG_KEYS],
  component: RemoteComfyuiBlock,
}

