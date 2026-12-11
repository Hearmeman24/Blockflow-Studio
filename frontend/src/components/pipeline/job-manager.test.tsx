/**
 * The floating run bubble. A circular button at the bottom right of every
 * route shows the number of active jobs: pipeline runs in flight and MCP
 * jobs. With none, it stays away. A ring around it reads the current status.
 * Hovering, keyboard focus or a click opens a card above it with one row per
 * active job and its current status; a row names the pipeline tab or the MCP
 * job, and each active row can be stopped.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { JobSnapshot } from '@/lib/types'

const { tabsCtx, mcpState } = vi.hoisted(() => ({
  tabsCtx: { current: null as null | Record<string, unknown> },
  mcpState: { current: [] as JobSnapshot[] },
}))

vi.mock('@/lib/pipeline/tabs-context', () => ({
  usePipelineTabs: () => tabsCtx.current,
}))

vi.mock('@/lib/hooks', () => ({
  useActiveMcpJobs: () => mcpState.current,
}))

vi.mock('@/lib/byok/api', () => ({
  cancelJob: vi.fn(() => Promise.resolve(true)),
}))

import { JobManager } from './job-manager'
import { cancelJob } from '@/lib/byok/api'

type Tab = { id: string; label: string }

function setup(opts: {
  tabs?: Tab[]
  activeTabId?: string
  runStates?: Record<string, string>
  checking?: Record<string, true>
  runtimeInfos?: Record<string, { blockLabel?: string; blockDetail?: string }>
}) {
  const setActiveTabId = vi.fn()
  const cancelTabPipeline = vi.fn()
  tabsCtx.current = {
    tabs: opts.tabs ?? [],
    activeTabId: opts.activeTabId ?? 't1',
    tabRunStates: opts.runStates ?? {},
    tabRunOutcomes: {},
    checkingTabs: opts.checking ?? {},
    tabRuntimeInfos: opts.runtimeInfos ?? {},
    setActiveTabId,
    cancelTabPipeline,
  }
  const utils = render(<JobManager />)
  return { ...utils, setActiveTabId, cancelTabPipeline }
}

const bubble = () => screen.queryByRole('button', { name: /^Active jobs/ })
const group = () => screen.queryByRole('group', { name: 'Active jobs' })

function mcpJob(overrides: Partial<JobSnapshot> = {}): JobSnapshot {
  return {
    job_id: 'job-1',
    source: 'mcp',
    provider: 'kie',
    model: 'kling-video',
    mode: 'text_to_video',
    status: 'RUNNING',
    remote_job_id: null,
    remote_status: null,
    progress: null,
    message: null,
    error: null,
    outputs: [],
    request: {},
    created_at: 0,
    updated_at: 0,
    completed_at: null,
    cancel_requested: false,
    ...overrides,
  }
}

beforeEach(() => {
  tabsCtx.current = null
  mcpState.current = []
  vi.mocked(cancelJob).mockClear().mockResolvedValue(true)
})

describe('JobManager bubble', () => {
  it('stays away while nothing runs', () => {
    const { container } = setup({ tabs: [{ id: 't1', label: 'One' }] })
    expect(container).toBeEmptyDOMElement()
  })

  it('shows only the number of active jobs on the bubble', () => {
    setup({ tabs: [{ id: 't1', label: 'One' }], runStates: { t1: 'running' } })
    const el = bubble()
    expect(el).toBeInTheDocument()
    expect(el?.textContent).toBe('1')
    expect(el).toHaveAttribute('title', expect.stringContaining('1 job active'))
  })

  it('wears a blue ring while jobs run', () => {
    setup({ tabs: [{ id: 't1', label: 'One' }], runStates: { t1: 'running' } })
    expect(bubble()?.className).toContain('ring-2')
    expect(bubble()?.className).toContain('ring-blue-500/60')
  })

  it('wears a neutral ring while jobs are only queued', () => {
    mcpState.current = [mcpJob({ status: 'QUEUED' })]
    setup({ tabs: [{ id: 't1', label: 'One' }] })
    expect(bubble()?.className).toContain('ring-muted-foreground/40')
  })

  it('names the current status on the bubble itself', () => {
    const first = setup({ tabs: [{ id: 't1', label: 'One' }], runStates: { t1: 'running' } })
    expect(bubble()).toHaveAttribute('title', expect.stringContaining('Running'))
    first.unmount()

    mcpState.current = [mcpJob({ status: 'QUEUED' })]
    setup({ tabs: [{ id: 't1', label: 'One' }] })
    expect(bubble()).toHaveAttribute('title', expect.stringContaining('Queued'))
  })

  it('sits left of and above the very bottom-right corner', () => {
    setup({ tabs: [{ id: 't1', label: 'One' }], runStates: { t1: 'running' } })
    const wrapper = bubble()!.parentElement
    expect(wrapper?.className).toContain('bottom-8')
    expect(wrapper?.className).toContain('right-8')
  })

  it('counts pipeline runs and MCP jobs together', () => {
    mcpState.current = [mcpJob(), mcpJob({ job_id: 'job-2' })]
    setup({ tabs: [{ id: 't1', label: 'One' }], runStates: { t1: 'running' } })
    expect(bubble()?.textContent).toBe('3')
  })

  it('shows a running MCP job even when no pipeline tab runs', () => {
    mcpState.current = [mcpJob()]
    setup({ tabs: [{ id: 't1', label: 'One' }] })
    expect(bubble()).toBeInTheDocument()
  })

  it('stays away when a pipeline finished and no MCP job runs', () => {
    setup({ tabs: [{ id: 't1', label: 'One' }], runStates: { t1: 'done' } })
    expect(bubble()).toBeNull()
  })

  it('opens a card on hover listing every active job with its status, and closes on leave', async () => {
    const user = userEvent.setup()
    mcpState.current = [mcpJob({ job_id: 'job-9', request: { label: 'Mia walk' }, progress: 0.4 })]
    setup({ tabs: [{ id: 't1', label: 'One' }], runStates: { t1: 'running' } })

    expect(group()).toBeNull()
    await user.hover(bubble()!)
    expect(group()).toBeInTheDocument()
    expect(screen.getByText('One')).toBeInTheDocument()
    expect(screen.getByText('Mia walk')).toBeInTheDocument()
    expect(screen.getByText(/40%/)).toBeInTheDocument()

    await user.unhover(bubble()!)
    expect(group()).toBeNull()
  })

  it('opens on keyboard focus, not only on hover', async () => {
    const user = userEvent.setup()
    setup({ tabs: [{ id: 't1', label: 'One' }], runStates: { t1: 'running' } })

    await user.tab()
    expect(group()).toBeInTheDocument()
  })

  it('stays open after a click pins it, and a second click releases it', async () => {
    const user = userEvent.setup()
    setup({ tabs: [{ id: 't1', label: 'One' }], runStates: { t1: 'running' } })

    // The click pins it open; leaving the pointer does not close it.
    await user.click(bubble()!)
    await user.unhover(bubble()!)
    expect(group()).toBeInTheDocument()

    // A second click unpins. The click re-hovers and re-focuses the bubble,
    // so both the pointer and the focus must leave before it closes.
    await user.click(bubble()!)
    await user.unhover(bubble()!)
    await act(async () => { (document.activeElement as HTMLElement | null)?.blur() })
    expect(group()).toBeNull()
  })

  it('stops an MCP job from the card', async () => {
    const user = userEvent.setup()
    mcpState.current = [mcpJob({ job_id: 'job-9', request: { label: 'Mia walk' } })]
    setup({ tabs: [{ id: 't1', label: 'One' }] })

    await user.click(bubble()!)
    await user.click(screen.getByRole('button', { name: 'Stop Mia walk' }))
    expect(cancelJob).toHaveBeenCalledWith('job-9')
  })

  it('stops a pipeline run from the card and switches tab on its row', async () => {
    const user = userEvent.setup()
    const { setActiveTabId, cancelTabPipeline } = setup({
      tabs: [{ id: 't1', label: 'One' }, { id: 't2', label: 'Two' }],
      runStates: { t1: 'running', t2: 'running' },
    })

    await user.click(bubble()!)
    await user.click(screen.getByRole('button', { name: /^Two\b/ }))
    expect(setActiveTabId).toHaveBeenCalledWith('t2')

    await user.click(screen.getByRole('button', { name: 'Stop One' }))
    expect(cancelTabPipeline).toHaveBeenCalledWith('t1')
  })

  it('names the running block and its detail in the pipeline row', async () => {
    const user = userEvent.setup()
    setup({
      tabs: [{ id: 't1', label: 'Car chase' }],
      runStates: { t1: 'running' },
      runtimeInfos: { t1: { blockLabel: 'Text to Image', blockDetail: 'step 10/30' } },
    })
    await user.click(bubble()!)
    expect(screen.getByText(/step 10\/30/)).toBeInTheDocument()
  })

  it('shows Queued for a queued MCP job', async () => {
    const user = userEvent.setup()
    mcpState.current = [mcpJob({ status: 'QUEUED' })]
    setup({ tabs: [{ id: 't1', label: 'One' }] })
    await user.click(bubble()!)
    expect(screen.getByText('Queued')).toBeInTheDocument()
  })
})