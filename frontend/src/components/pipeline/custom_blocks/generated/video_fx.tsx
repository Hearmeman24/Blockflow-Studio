// AUTO-GENERATED. DO NOT EDIT.
// Source: custom_blocks/video_fx/frontend.block.tsx
'use client'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Slider } from '@/components/ui/slider'
import { BlockField } from '@/components/pipeline/block-field'
import { SwitchRow } from '@/components/pipeline/pieces/switch-row'
import { useMissingOutputWarning } from '@/lib/pipeline/pieces/use-missing-output-warning'
import { useVideoTool } from '@/lib/pipeline/pieces/use-video-tool'
import { useHeaderWarnings } from '@/lib/pipeline/use-header-warnings'
import { useMutation } from '@/lib/mutation'
import { postFile } from '@/lib/post-file'
import { useSessionState } from '@/lib/use-session-state'
import { pickFiles } from '@/lib/file-picker'
import { directBackendUrl } from '@/lib/backend-url'
import { plural } from '@/lib/utils'
import {
  PORT_VIDEO,
  type BlockDef,
  type BlockComponentProps,
} from '@/lib/pipeline/registry'

// Bypass the Next.js dev-server proxy (undici has a ~5 min idle-socket
// timeout that kills long RIFE jobs mid-flight). FastAPI is local and
// CORS-open, so a direct call is fine here.
const RUN_ENDPOINT = directBackendUrl('/api/blocks/video_fx/run')
const UPLOAD_LUT_ENDPOINT = directBackendUrl('/api/blocks/video_fx/upload-lut')

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))

function VideoFxBlock(props: BlockComponentProps) {
  const { blockId, setStatusMessage, setHeaderWarnings } = props
  const [speedEnabled, setSpeedEnabled] = useSessionState(`block_${blockId}_speed_enabled`, false)
  const [speed, setSpeed] = useSessionState(`block_${blockId}_speed`, 1.0)
  const [smooth, setSmooth] = useSessionState(`block_${blockId}_smooth`, false)
  const [smoothFps, setSmoothFps] = useSessionState(`block_${blockId}_smooth_fps`, 60)
  const [smoothMatchSource, setSmoothMatchSource] = useSessionState(
    `block_${blockId}_smooth_match_source`,
    true,
  )
  const [loopEnabled, setLoopEnabled] = useSessionState(`block_${blockId}_loop_enabled`, false)
  const [loopCount, setLoopCount] = useSessionState(`block_${blockId}_loop_count`, 2)
  const [boomerang, setBoomerang] = useSessionState(`block_${blockId}_boomerang`, false)
  const [lutEnabled, setLutEnabled] = useSessionState(`block_${blockId}_lut_enabled`, false)
  const [lutPath, setLutPath] = useSessionState(`block_${blockId}_lut_path`, '')
  const [lutName, setLutName] = useSessionState(`block_${blockId}_lut_name`, '')

  const tool = useVideoTool(props, {
    endpoint: RUN_ENDPOINT,
    payload: (videos) => ({
      videos,
      speed_enabled: speedEnabled,
      speed,
      smooth,
      smooth_fps: smoothFps,
      smooth_match_source: smoothMatchSource,
      loop_enabled: loopEnabled,
      loop_count: loopCount,
      boomerang,
      lut_enabled: lutEnabled,
      lut_path: lutEnabled ? lutPath || null : null,
    }),
    output: (res) => {
      const out = Array.isArray(res.videos) ? res.videos.filter((v): v is string => typeof v === 'string') : []
      return out.length > 0 ? out : null
    },
    progress: (n) => `Processing ${plural(n, 'video')}…`,
    done: (n) => `Processed ${plural(n, 'clip')}`,
    failed: 'FX failed',
  })

  const missingOutput = useMissingOutputWarning(blockId, 'video')
  useHeaderWarnings(setHeaderWarnings, missingOutput ? [missingOutput] : [])

  const lutUpload = useMutation(async (file: File) => {
    setStatusMessage(`Uploading LUT ${file.name}…`)
    const data = await postFile(UPLOAD_LUT_ENDPOINT, file)
    if (!data.ok || typeof data.path !== 'string') throw new Error(data.error ?? 'Upload failed')
    const name = typeof data.name === 'string' && data.name ? data.name : file.name
    setLutPath(data.path)
    setLutName(name)
    setStatusMessage(`LUT loaded: ${name}`)
  }, { message: (err) => {
    const msg = err instanceof Error ? err.message : String(err)
    setStatusMessage(msg)
    return msg
  } })

  return (
    <div>
      <SwitchRow label="Speed" checked={speedEnabled} onCheckedChange={setSpeedEnabled}>
        <BlockField label="Speed" hint={`${speed.toFixed(2)}x`}>
          <Slider min={0.25} max={4.0} step={0.05} value={[speed]} onValueChange={(v) => setSpeed(Number(v[0]))} />
        </BlockField>
        <SwitchRow label="Smooth (optical flow)" checked={smooth} onCheckedChange={setSmooth} />
        {smooth && <SwitchRow label="Match source fps" checked={smoothMatchSource} onCheckedChange={setSmoothMatchSource} />}
        {smooth && !smoothMatchSource && (
          <BlockField label="Target fps" htmlFor={`${blockId}-fps`}>
            <Input
              id={`${blockId}-fps`}
              type="number"
              min={24}
              max={120}
              value={smoothFps}
              onChange={(e) => setSmoothFps(clamp(Number(e.target.value) || 60, 24, 120))}
              className="h-7 w-16 text-xs"
            />
          </BlockField>
        )}
        {smooth && (
          <p className="text-3xs text-muted-foreground">
            RIFE optical flow (Vulkan/Metal). Run scripts/install_rife.sh once.
          </p>
        )}
      </SwitchRow>

      <SwitchRow label="Loop / Boomerang" checked={loopEnabled} onCheckedChange={setLoopEnabled}>
        <BlockField label="Loop count" htmlFor={`${blockId}-loops`}>
          <Input
            id={`${blockId}-loops`}
            type="number"
            min={1}
            max={8}
            value={loopCount}
            onChange={(e) => setLoopCount(clamp(Number(e.target.value) || 1, 1, 8))}
            className="h-7 w-16 text-xs"
          />
        </BlockField>
        <SwitchRow label="Boomerang (forward+reverse)" checked={boomerang} onCheckedChange={setBoomerang} />
      </SwitchRow>

      <SwitchRow label="LUT (.cube)" checked={lutEnabled} onCheckedChange={setLutEnabled}>
        <BlockField label="LUT file" hint={lutName || undefined}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 w-full text-xs"
            disabled={lutUpload.pending}
            onClick={async () => {
              const files = await pickFiles({ slug: 'video_fx:lut', accept: '.cube', description: 'LUT (.cube)' })
              if (files?.[0]) await lutUpload.run(files[0])
            }}
          >
            {lutUpload.pending ? 'Uploading…' : lutName ? 'Choose another .cube' : 'Choose .cube file'}
          </Button>
        </BlockField>
      </SwitchRow>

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
        {tool.running ? 'Processing…' : 'Re-run FX'}
      </Button>
    </div>
  )
}

export const blockDef: BlockDef = {
  type: 'videoFx',
  label: 'Video FX',
  description: 'Apply speed, loop/boomerang, and LUT effects per video (ffmpeg)',
  size: 'md',
  role: 'video',
  canStart: false,
  inputs: [{ name: 'video', kind: PORT_VIDEO, required: true }],
  outputs: [{ name: 'video', kind: PORT_VIDEO }],
  configKeys: [
    'speed_enabled', 'speed', 'smooth', 'smooth_fps', 'smooth_match_source',
    'loop_enabled', 'loop_count', 'boomerang',
    'lut_enabled', 'lut_path',
  ],
  component: VideoFxBlock,
}

