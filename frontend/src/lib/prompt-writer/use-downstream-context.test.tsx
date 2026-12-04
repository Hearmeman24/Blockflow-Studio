/**
 * The hook that finds a Prompt Writer's downstream consumers (ledger
 * generation blocks and Remote ComfyUI) and resolves the two facts each would
 * use. Follows the pipeline's own source resolution and re-renders when a
 * consumer's saved values change, like `use-downstream-limits`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import { SWRConfig } from 'swr'
import type { ReactNode } from 'react'
import '@/components/pipeline/custom_blocks/_register'
import { CATALOG_BOTH } from '@/lib/byok/__fixtures__'
import { PipelineProvider, usePipeline } from '@/lib/pipeline/pipeline-context'
import { PipelineTabsProvider } from '@/lib/pipeline/tabs-context'
import { walkBlocks } from '@/lib/pipeline/tree-utils'
import type { ProviderCatalog } from '@/lib/byok/types'
import { useSessionState } from '@/lib/use-session-state'
import type { WorkflowList } from '@/lib/remote-comfyui/types'
import { PORT_TEXT, PORT_VIDEO, registerBlockDef } from '@/lib/pipeline/registry'
import { REMOTE_UNREADABLE_REASON, type DownstreamFacts } from './downstream-context'
import { useDownstreamContext } from './use-downstream-context'

// Two synthetic consumers for the declared-facts family: one declares both
// knobs (aspect without a default), one declares duration only.
registerBlockDef({
  type: 'declaredBlock',
  label: 'Declared Block',
  description: '',
  size: 'md',
  canStart: false,
  inputs: [{ name: 'prompt', kind: PORT_TEXT }],
  outputs: [{ name: 'video', kind: PORT_VIDEO }],
  configKeys: ['params'],
  component: () => null,
  contextFacts: {
    duration: { key: 'params', path: 'duration', default: 5 },
    aspect_ratio: { key: 'params', path: 'aspect_ratio' },
  },
})
registerBlockDef({
  type: 'declaredPartial',
  label: 'Declared Partial',
  description: '',
  size: 'md',
  canStart: false,
  inputs: [{ name: 'prompt', kind: PORT_TEXT }],
  outputs: [{ name: 'video', kind: PORT_VIDEO }],
  configKeys: ['params'],
  component: () => null,
  contextFacts: { duration: { key: 'params', path: 'duration' } },
})

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

let tab = 0
let catalog: ProviderCatalog = CATALOG_BOTH
/** The pod's answer for GET /api/remote-comfyui/workflows; null = the request fails. */
let workflowsAnswer: WorkflowList | null = {
  pod: 'pod-1', incomplete: false, workflows: [{
    id: 'wf1', version: 1, title: 'My Wan workflow', inputs: [], min_files: 0, output_kind: 'video', loras: null, digest: 'd1',
    controls: [
      { name: 'num_frames', type: 'integer', label: 'Frames', unit: 's', min: 1, max: 120, default: 24 },
      { name: 'size', type: 'select', label: 'Size', options: ['16:9', '4:3', '1:1'], default: '16:9' },
    ],
  }], skipped: [],
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  localStorage.clear()
  catalog = CATALOG_BOTH
  workflowsAnswer = {
    pod: 'pod-1', incomplete: false, workflows: [{
      id: 'wf1', version: 1, title: 'My Wan workflow', inputs: [], min_files: 0, output_kind: 'video', loras: null, digest: 'd1',
      controls: [
        { name: 'num_frames', type: 'integer', label: 'Frames', unit: 's', min: 1, max: 120, default: 24 },
        { name: 'size', type: 'select', label: 'Size', options: ['16:9', '4:3', '1:1'], default: '16:9' },
      ],
    }], skipped: [],
  }
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === '/api/providers/catalog') return json(catalog)
    if (url === '/api/remote-comfyui/workflows') {
      if (!workflowsAnswer) return json({ ok: false, error: 'The pod is not reachable.', kind: 'network' }, 503)
      return json({ ok: true, ...workflowsAnswer })
    }
    return json({ ok: true })
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => vi.unstubAllGlobals())

function Probe() {
  const { pipeline } = usePipeline()
  const id = [...walkBlocks(pipeline.blocks)][0].id
  const state = useDownstreamContext(id)
  const line = (f: DownstreamFacts) =>
    `${f.label}[${f.knobs.duration.available ? f.knobs.duration.value : f.knobs.duration.reason}|${f.knobs.aspect_ratio.available ? f.knobs.aspect_ratio.value : f.knobs.aspect_ratio.reason}]`
  return (
    <div>
      <p data-testid="loading">{String(state.loading)}</p>
      <p data-testid="workflows">{state.workflows ? state.workflows.kind : 'null'}</p>
      <p data-testid="consumers">{state.consumers.map(line).join(';')}</p>
    </div>
  )
}

/** Stands in for a consumer block's own saved choices. */
function Selector({ index, field, value }: { index: number; field: string; value: unknown }) {
  const { pipeline } = usePipeline()
  const id = [...walkBlocks(pipeline.blocks)][index].id
  const [, set] = useSessionState<unknown>(`block_${id}_${field}`, null)
  return <button type="button" onClick={() => set(value)}>{`set ${field}`}</button>
}

function renderFlow(blocks: unknown[], extra?: ReactNode) {
  const flowJson = JSON.stringify({ name: 't', version: 2, schema_version: 3, created_at: '', blocks })
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <PipelineTabsProvider>
        <PipelineProvider tabId={`udc-${++tab}`} flowJson={flowJson}>
          <Probe />
          {extra}
        </PipelineProvider>
      </PipelineTabsProvider>
    </SWRConfig>,
  )
}

const consumers = () => screen.getByTestId('consumers').textContent
const workflowState = () => screen.getByTestId('workflows').textContent

describe('useDownstreamContext', () => {
  it('has no consumers, no workflow read and no loading with nothing downstream', async () => {
    renderFlow([{ type: 'promptWriter' }, { type: 'videoViewer' }])
    await waitFor(() => expect(screen.getByTestId('loading').textContent).toBe('false'))
    expect(consumers()).toBe('')
    expect(workflowState()).toBe('null')
    expect(fetchMock.mock.calls.filter(([u]) => String(u) === '/api/remote-comfyui/workflows')).toHaveLength(0)
  })

  it('resolves a ledger consumer with the ledger defaults, and follows its saved provider, model and params', async () => {
    renderFlow(
      [{ type: 'promptWriter' }, { type: 'textToVideo' }],
      <Selector index={1} field="params" value={{ duration: 10, resolution: null, aspect_ratio: '4:3', settings: {} }} />,
    )
    // Nothing saved yet: the first configured provider's first model, its defaults.
    await waitFor(() => expect(consumers()).toBe('Text to Video[5|16:9]'))
    act(() => screen.getByRole('button', { name: 'set params' }).click())
    await waitFor(() => expect(consumers()).toBe('Text to Video[10|4:3]'))
  })

  it('keeps a model with no duration control unavailable with its reason', async () => {
    renderFlow([{ type: 'promptWriter' }, { type: 'textToImage' }])
    await waitFor(() => expect(consumers()).toContain('Seedream 5 Pro has no duration control.'))
    expect(consumers()).toContain('|1:1]')
  })

  it('ignores disabled consumers and blocks of other kinds', async () => {
    renderFlow([
      { type: 'promptWriter' },
      { type: 'textToVideo', disabled: true },
      { type: 'videoViewer' },
    ])
    await waitFor(() => expect(screen.getByTestId('loading').textContent).toBe('false'))
    expect(consumers()).toBe('')
  })

  it('reads a Remote ComfyUI consumer from the pod workflow list and its drafts', async () => {
    renderFlow(
      [{ type: 'promptWriter' }, { type: 'remoteComfyui' }],
      <>
        <Selector index={1} field="workflow_id" value="wf1" />
        <Selector index={1} field="settings" value={{ wf1: { num_frames: 8 } }} />
      </>,
    )
    // No workflow chosen yet in the block.
    await waitFor(() => expect(consumers()).toBe('Remote ComfyUI[Choose a workflow in Remote ComfyUI.|Choose a workflow in Remote ComfyUI.]'))
    act(() => screen.getByRole('button', { name: 'set workflow_id' }).click())
    await waitFor(() => expect(consumers()).toBe('Remote ComfyUI[24|16:9]'))
    act(() => screen.getByRole('button', { name: 'set settings' }).click())
    await waitFor(() => expect(consumers()).toBe('Remote ComfyUI[8|16:9]'))
  })

  it('a Remote ComfyUI consumer whose list could not be read is unavailable with that reason', async () => {
    workflowsAnswer = null
    renderFlow([{ type: 'promptWriter' }, { type: 'remoteComfyui' }])
    await waitFor(() => expect(consumers()).toBe(`Remote ComfyUI[${REMOTE_UNREADABLE_REASON}|${REMOTE_UNREADABLE_REASON}]`))
    expect(workflowState()).toBe('error')
    expect(fetchMock.mock.calls.filter(([u]) => String(u) === '/api/remote-comfyui/workflows')).toHaveLength(1)
  })

  it('several consumers keep pipeline order', async () => {
    renderFlow([
      { type: 'promptWriter' },
      { type: 'textToVideo', label: 'T2V' },
      { type: 'remoteComfyui', label: 'RCC', branches: [[{ type: 'textToImage', label: 'T2I' }]] },
    ])
    await waitFor(() => expect(consumers()).toContain('T2V['))
    const names = consumers()!.split(';').map((s) => s.split('[')[0])
    expect(names).toEqual(['T2V', 'RCC', 'T2I'])
  })

  it('finds a block that declares its facts and follows its stored params', async () => {
    renderFlow(
      [{ type: 'promptWriter' }, { type: 'declaredBlock' }],
      <Selector index={1} field="params" value={{ duration: 12, resolution: null, aspect_ratio: '4:3', settings: {} }} />,
    )
    // Nothing stored yet: the declared default for duration, no default for aspect.
    await waitFor(() => expect(consumers()).toBe('Declared Block[5|Declared Block has no aspect ratio set.]'))
    act(() => screen.getByRole('button', { name: 'set params' }).click())
    await waitFor(() => expect(consumers()).toBe('Declared Block[12|4:3]'))
  })

  it('an undeclared knob is unavailable with the not-exposed reason', async () => {
    renderFlow([{ type: 'promptWriter' }, { type: 'declaredPartial' }])
    await waitFor(() => expect(consumers()).toBe('Declared Partial[Declared Partial has no duration set.|Declared Partial does not expose aspect ratio.]'))
  })
})