/** Remote ComfyUI warns like the generation blocks when nothing shows its output. */
import { useEffect } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('sonner', () => ({ toast: { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() } }))

import '@/components/pipeline/custom_blocks/_register'
import { BlockCard } from '@/components/pipeline/block-card'
import { BlockLayoutProvider } from '@/lib/pipeline/block-layout-context'
import { PipelineProvider, usePipeline } from '@/lib/pipeline/pipeline-context'
import { PipelineTabsProvider } from '@/lib/pipeline/tabs-context'
import { I2V, R2V, T2V, remoteBackend } from '@/test-utils/remote-comfyui-harness'

let pipeline: ReturnType<typeof usePipeline>
let tab = 0

function Canvas() {
  const value = usePipeline()
  useEffect(() => { pipeline = value })
  const remote = value.pipeline.blocks.find((b) => b.type === 'remoteComfyui')!
  return <BlockCard block={remote} displayNumber="1" />
}

async function renderFlow(after: unknown[]) {
  const remote = { type: 'remoteComfyui', config: { workflow_id: 't2v', prompt: 'x', use_upstream_prompt: false, settings: {} } }
  const flowJson = JSON.stringify({ name: 'f', version: 1, schema_version: 6, created_at: '', blocks: [remote, ...after] })
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <PipelineTabsProvider>
        <PipelineProvider tabId={`rc-mo-${++tab}`} flowJson={flowJson}>
          <BlockLayoutProvider><Canvas /></BlockLayoutProvider>
        </PipelineProvider>
      </PipelineTabsProvider>
    </SWRConfig>,
  )
  await screen.findByText('Ready')
}

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  remoteBackend().workflows = [T2V, I2V, R2V]
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('with nothing after it, offers to add the viewer for the workflow\'s output', async () => {
  await renderFlow([])
  fireEvent.click(await screen.findByRole('button', { name: /warning: No output block/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Add Video Viewer' }))
  await waitFor(() => expect(pipeline.pipeline.blocks.map((b) => b.type)).toEqual(['remoteComfyui', 'videoViewer']))
})

it('says nothing when a viewer reads the output', async () => {
  await renderFlow([{ type: 'videoViewer' }])
  expect(screen.queryByRole('button', { name: /warning: No output block/ })).toBeNull()
})
