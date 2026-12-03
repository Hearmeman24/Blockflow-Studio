// AUTO-GENERATED. DO NOT EDIT.
// Source: custom_blocks/video_stitcher/frontend.block.tsx
'use client'

import { Button } from '@/components/ui/button'
import { Slider } from '@/components/ui/slider'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { BlockField } from '@/components/pipeline/block-field'
import { useVideoTool } from '@/lib/pipeline/pieces/use-video-tool'
import { useSessionState } from '@/lib/use-session-state'
import { plural } from '@/lib/utils'
import {
  PORT_VIDEO,
  type BlockDef,
  type BlockComponentProps,
} from '@/lib/pipeline/registry'

const RUN_ENDPOINT = '/api/blocks/video_stitcher/run'

const TRANSITIONS = [
  { value: 'none', label: 'None (hard cut)' },
  { value: 'fade', label: 'Fade' },
  { value: 'slide', label: 'Slide' },
  { value: 'wipe', label: 'Wipe' },
  { value: 'circle', label: 'Circle' },
  { value: 'pixelize', label: 'Pixelize' },
] as const

function VideoStitcherBlock(props: BlockComponentProps) {
  const { blockId } = props
  const [transition, setTransition] = useSessionState(`block_${blockId}_transition`, 'fade')
  const [duration, setDuration] = useSessionState(`block_${blockId}_duration`, 0.5)

  const tool = useVideoTool(props, {
    endpoint: RUN_ENDPOINT,
    payload: (videos) => ({ videos, transition, duration: transition === 'none' ? 0 : duration }),
    output: (res) => String(res.local_video_url || res.video_url || '').trim() || null,
    progress: (n) => `Stitching ${plural(n, 'video')}…`,
    done: (n) => `Stitched (${plural(n, 'clip')})`,
    failed: 'Stitch failed',
  })
  const stitched = typeof tool.output === 'string' ? tool.output : ''

  return (
    <div>
      <BlockField label="Transition" htmlFor={`${blockId}-transition`}>
        <Select value={transition} onValueChange={setTransition}>
          <SelectTrigger id={`${blockId}-transition`} className="h-8 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TRANSITIONS.map((t) => (
              <SelectItem key={t.value} value={t.value}>
                {t.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </BlockField>

      <BlockField label="Duration" hint={`${duration.toFixed(2)}s`}>
        <Slider
          min={0.1}
          max={2.0}
          step={0.05}
          value={[duration]}
          onValueChange={(v) => setDuration(Number(v[0]))}
          disabled={transition === 'none'}
        />
      </BlockField>

      <p className="text-3xs text-muted-foreground">
        {tool.clipCount > 0 ? `${plural(tool.clipCount, 'clip')} from upstream` : 'Waiting for video input…'}
      </p>

      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-8 w-full text-xs"
        disabled={tool.running || tool.clipCount === 0}
        onClick={tool.rerun}
      >
        {tool.running ? 'Stitching…' : 'Re-stitch'}
      </Button>

      {stitched && !tool.running && (
        <video
          src={stitched}
          className="w-full rounded-md border border-border/60"
          controls
          loop
          muted
          aria-label="Stitched video output"
        >
          <track kind="captions" />
        </video>
      )}
    </div>
  )
}

export const blockDef: BlockDef = {
  type: 'videoStitcher',
  label: 'Video Stitcher',
  description: 'Combine an ordered list of videos into one (ffmpeg, with optional crossfade)',
  size: 'md',
  role: 'video',
  canStart: false,
  inputs: [{ name: 'video', kind: PORT_VIDEO, required: true }],
  outputs: [{ name: 'video', kind: PORT_VIDEO }],
  configKeys: ['transition', 'duration'],
  component: VideoStitcherBlock,
}

