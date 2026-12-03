/** Video FX warns like the generation blocks when nothing shows its output. */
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

let pipeline: ReturnType<typeof usePipeline>
let tab = 0

function Canvas() {
  const value = usePipeline()
  useEffect(() => { pipeline = value })
  const fx = value.pipeline.blocks.find((b) => b.type === 'videoFx')!
  return <BlockCard block={fx} displayNumber="1" />
}

function renderFlow(after: unknown[]) {
  const flowJson = JSON.stringify({ name: 'f', version: 1, schema_version: 6, created_at: '', blocks: [{ type: 'videoFx' }, ...after] })
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <PipelineTabsProvider>
        <PipelineProvider tabId={`fx-mo-${++tab}`} flowJson={flowJson}>
          <BlockLayoutProvider><Canvas /></BlockLayoutProvider>
        </PipelineProvider>
      </PipelineTabsProvider>
    </SWRConfig>,
  )
}

beforeEach(() => { sessionStorage.clear(); localStorage.clear() })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('with nothing after it, offers to add a Video Viewer', async () => {
  renderFlow([])
  fireEvent.click(await screen.findByRole('button', { name: /warning: No output block/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Add Video Viewer' }))
  await waitFor(() => expect(pipeline.pipeline.blocks.map((b) => b.type)).toEqual(['videoFx', 'videoViewer']))
})

it('says nothing when a viewer reads the output', async () => {
  renderFlow([{ type: 'videoViewer' }])
  await screen.findByText('Video FX')
  expect(screen.queryByRole('button', { name: /warning: No output block/ })).toBeNull()
})
