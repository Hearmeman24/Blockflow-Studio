// AUTO-GENERATED. DO NOT EDIT.
// Source: custom_blocks/remote_comfyui/frontend.block.tsx
'use client'

import { REMOTE_COMFYUI_CONFIG_KEYS, RemoteComfyuiBlock } from '@/components/remote-comfyui/remote-comfyui-block'
import { PORT_AUDIO, PORT_IMAGE, PORT_METADATA, PORT_TEXT, PORT_VIDEO, type BlockDef } from '@/lib/pipeline/registry'

export const blockDef: BlockDef = {
  type: 'remoteComfyui',
  label: 'Remote ComfyUI',
  description: 'Run a labelled workflow on your own ComfyUI pod on RunPod.',
  size: 'lg',
  role: 'video',
  canStart: true,
  // No starterPrereqs: an inserted Image Loader would sit between an image
  // generation block and this one, and become its image source.
  suggestedUpstream: ['omniReferenceLoader', 'uploadImageToTmpfiles', 'loadCharacter', 'promptWriter', 'textToImage'],
  suggestedDownstream: ['videoViewer', 'imageViewer'],
  inputs: [
    { name: 'text', kind: PORT_TEXT, required: false },
    { name: 'image', kind: PORT_IMAGE, required: false },
    { name: 'video', kind: PORT_VIDEO, required: false },
    { name: 'audio', kind: PORT_AUDIO, required: false },
  ],
  // The chosen workflow's kind is the active one (setOutputHint). The metadata is
  // what the job ran with, seed included, for Artifacts.
  outputs: [
    { name: 'image', kind: PORT_IMAGE },
    { name: 'video', kind: PORT_VIDEO },
    { name: 'metadata', kind: PORT_METADATA },
  ],
  configKeys: [...REMOTE_COMFYUI_CONFIG_KEYS],
  component: RemoteComfyuiBlock,
}

