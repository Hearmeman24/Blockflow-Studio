/**
 * The Run button while a run's preflights are checked: the one Run and Stop
 * button says it is checking and stops the check.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('sonner', () => ({ toast: { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/api', () => ({
  saveRun: vi.fn(() => Promise.resolve({ ok: true })),
  fetchFlow: vi.fn(),
  fetchFlows: vi.fn(() => Promise.resolve({ ok: true, flows: [] })),
  saveFlowToDisk: vi.fn(),
}))
vi.mock('@/lib/settings/shortcuts-client', () => ({
  ShortcutPrefsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

const execute = vi.fn()
const answers: Array<(messages: string[]) => void> = []
let finishBlock = () => {}

vi.mock('../pipeline-view', () => ({ PipelineView: () => <OneBlock /> }))

import { useEffect } from 'react'
import { usePipeline } from '@/lib/pipeline/pipeline-context'
import { registerBlockDef } from '@/lib/pipeline/registry'
import { useRunPreflight } from '@/lib/pipeline/run-preflight'
import { PipelineTabsProvider } from '@/lib/pipeline/tabs-context'
import { PipelineTabs } from '../pipeline-tabs'

function OneBlock() {
  const { registerBlockExecute } = usePipeline()
  useEffect(() => {
    registerBlockExecute('only', async () => {
      execute()
      await new Promise<void>((resolve) => { finishBlock = resolve })
    })
  }, [registerBlockExecute])
  useRunPreflight('only', () => new Promise((resolve) => answers.push(resolve)))
  return null
}

beforeAll(() => {
  registerBlockDef({
    type: 'pt_block', label: 'Pod', description: '', size: 'sm', canStart: true,
    inputs: [], outputs: [], component: () => null,
  })
})

beforeEach(() => {
  localStorage.clear()
  execute.mockReset()
  answers.length = 0
  localStorage.setItem('pipeline_tabs_v2', JSON.stringify({ tabs: [{ id: 'pt', label: 'pt' }], activeTabId: 'pt' }))
  localStorage.setItem('pipeline_v2_pt', JSON.stringify({ id: 'default', blocks: [{ id: 'only', type: 'pt_block' }] }))
})

const button = (name: string | RegExp) => screen.queryByRole('button', { name })

describe('the Run button', () => {
  it('says it is checking and stops the check; Run is back and nothing ran', async () => {
    const user = userEvent.setup()
    render(<PipelineTabsProvider><PipelineTabs /></PipelineTabsProvider>)
    await user.click(await screen.findByRole('button', { name: 'Run Pipeline' }))
    const stop = await screen.findByRole('button', { name: 'Checking… Stop' })
    expect(button('Run Pipeline')).toBeNull()
    expect(button('Loop')).toBeNull()
    expect(button('Stop & Save')).toBeNull()
    expect(button('Cancel')).toBeInTheDocument()

    await user.click(stop)
    expect(await screen.findByRole('button', { name: 'Run Pipeline' })).toBeInTheDocument()
    expect(button('Continue')).toBeNull()
    expect(execute).not.toHaveBeenCalled()
  })

  it('becomes Stop & Save and Cancel once the checks pass', async () => {
    const user = userEvent.setup()
    render(<PipelineTabsProvider><PipelineTabs /></PipelineTabsProvider>)
    await user.click(await screen.findByRole('button', { name: 'Run Pipeline' }))
    await screen.findByRole('button', { name: 'Checking… Stop' })
    await act(async () => { answers[0]([]) })
    expect(await screen.findByRole('button', { name: 'Stop & Save' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    expect(button(/Checking/)).toBeNull()
    expect(execute).toHaveBeenCalledTimes(1)
    await act(async () => { finishBlock() })
    await waitFor(() => expect(button('Run Pipeline')).toBeInTheDocument())
  })

  it('keeps the loop\'s count while a loop run is checked', async () => {
    const user = userEvent.setup()
    render(<PipelineTabsProvider><PipelineTabs /></PipelineTabsProvider>)
    await user.click(await screen.findByRole('button', { name: 'Loop' }))
    await user.click(await screen.findByRole('button', { name: 'Checking… Stop Loop (1)' }))
    expect(await screen.findByRole('button', { name: 'Run Pipeline' })).toBeInTheDocument()
    expect(execute).not.toHaveBeenCalled()
  })
})
