/** Choosing a workflow turns the Omni Reference Loader before the block off and on, in the real pipeline. */
import { useEffect } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('sonner', () => ({ toast: { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() } }))

import '@/components/pipeline/custom_blocks/_register'
import { toast } from 'sonner'
import { BlockCard } from '@/components/pipeline/block-card'
import { BlockLayoutProvider } from '@/lib/pipeline/block-layout-context'
import { PipelineProvider, usePipeline } from '@/lib/pipeline/pipeline-context'
import { getRunBlockers } from '@/lib/pipeline/run-blockers'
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

/** The pipeline's blocks, with its Remote ComfyUI block on screen. */
async function renderFlow(workflowId: string, before: unknown[], after: unknown[] = []) {
  const remote = { type: 'remoteComfyui', config: { workflow_id: workflowId, prompt: 'x', use_upstream_prompt: false, settings: {} } }
  const flowJson = JSON.stringify({ name: 'f', version: 1, schema_version: 6, created_at: '', blocks: [...before, remote, ...after] })
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <PipelineTabsProvider>
        <PipelineProvider tabId={`omni-${++tab}`} flowJson={flowJson}>
          <BlockLayoutProvider><Canvas /></BlockLayoutProvider>
        </PipelineProvider>
      </PipelineTabsProvider>
    </SWRConfig>,
  )
  await screen.findByText('Ready')
}

const OMNI = { type: 'omniReferenceLoader' }
const OFF = 'Omni Reference Loader is turned off: this workflow doesn\'t use it.'
const find = (type: string) => pipeline.pipeline.blocks.find((b) => b.type === type)!
const isOff = () => find('omniReferenceLoader').disabled === true
const toasts = () => vi.mocked(toast.info).mock.calls.map(([message]) => message)

async function choose(title: string) {
  const user = userEvent.setup()
  await user.click(screen.getByLabelText('Workflow'))
  await user.click(await screen.findByRole('option', { name: title }))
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
  vi.mocked(toast.info).mockClear()
})

it('Text to Video turns it off, and is ready to run without it', async () => {
  await renderFlow('r2v', [OMNI])
  expect(isOff()).toBe(false)
  await choose('Text to Video')
  expect(isOff()).toBe(true)
  expect(toasts()).toEqual([OFF])
  await waitFor(() => expect(getRunBlockers(find('remoteComfyui').id)).toEqual([]))
})

it('Image to Video turns it off, and uses the Image Loader before it', async () => {
  await renderFlow('r2v', [{ type: 'uploadImageToTmpfiles' }, OMNI])
  const sources = () => pipeline.getPortSources(find('remoteComfyui').id, 'image').map((s) => s.blockId)
  expect(sources()).toEqual([find('omniReferenceLoader').id])
  await choose('Image to Video')
  expect(isOff()).toBe(true)
  expect(sources()).toEqual([find('uploadImageToTmpfiles').id])
  expect(toasts()).toEqual([OFF])
})

it('References to Video turns it back on, and takes all its kinds', async () => {
  await renderFlow('t2v', [{ ...OMNI, disabled: true }])
  expect(isOff()).toBe(true)
  await choose('References to Video')
  expect(isOff()).toBe(false)
  expect(toasts()).toEqual(['Omni Reference Loader is back on: this workflow uses it.'])
  const { id } = find('omniReferenceLoader')
  for (const kind of ['image', 'video', 'audio']) {
    expect(pipeline.getPortSources(find('remoteComfyui').id, kind).map((s) => s.blockId)).toEqual([id])
  }
})

it('stays on when another block uses it too', async () => {
  await renderFlow('r2v', [OMNI], [{ type: 'omniReferenceToVideo' }])
  await choose('Text to Video')
  expect(isOff()).toBe(false)
  expect(toasts()).toEqual([])
})
