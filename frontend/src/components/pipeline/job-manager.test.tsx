/**
 * The floating run-status pill. While at least one pipeline runs it is a small
 * pill plastered top right next to the canvas Recenter button. Without any
 * hover it reads, at a glance: the pipeline state (checking/running/finished/
 * blocked/stopped) and, while a block runs or a run stopped on one, that
 * block and its live status. Hovering, focusing or clicking it that pins it
 * slides a card open below with one row per running pipeline.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, within } from '@testing-library/react'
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
  runOutcomes?: Record<string, string | null>
  checking?: Record<string, true>
  runtimeInfos?: Record<string, { blockLabel?: string; blockDetail?: string }>
}) {
  const setActiveTabId = vi.fn()
  const cancelTabPipeline = vi.fn()
  tabsCtx.current = {
    tabs: opts.tabs ?? [],
    activeTabId: opts.activeTabId ?? 't1',
    tabRunStates: opts.runStates ?? {},
    tabRunOutcomes: opts.runOutcomes ?? {},
    checkingTabs: opts.checking ?? {},
    tabRuntimeInfos: opts.runtimeInfos ?? {},
    setActiveTabId,
    cancelTabPipeline,
  }
  const utils = render(<JobManager />)
  return { ...utils, setActiveTabId, cancelTabPipeline }
}

const group = () => screen.queryByRole('group', { name: 'Pipeline runs' })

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

describe('JobManager', () => {
  it('stays hidden while nothing runs and no run has ended', () => {
    const { container } = setup({ tabs: [{ id: 't1', label: 'One' }] })
    expect(container).toBeEmptyDOMElement()
  })

  it('shows a running MCP job even when no pipeline tab runs', () => {
    mcpState.current = [mcpJob()]
    const { container } = setup({ tabs: [{ id: 't1', label: 'One' }] })
    expect(screen.getByRole('button', { name: /1 MCP job running/ })).toBeInTheDocument()
    expect(container).not.toBeEmptyDOMElement()
  })

  it('reads the running MCP count while a pipeline runs too', () => {
    mcpState.current = [mcpJob()]
    setup({ tabs: [{ id: 't1', label: 'One' }], runStates: { t1: 'running' } })
    expect(screen.getByRole('button', { name: 'Running · Starting… · +1 MCP job running' })).toBeInTheDocument()
  })

  it('lists MCP jobs in the card with their label, and stops one from the card', async () => {
    const user = userEvent.setup()
    mcpState.current = [mcpJob({ job_id: 'job-9', request: { label: 'Mia walk' } })]
    const { container } = setup({ tabs: [{ id: 't1', label: 'One' }] })
    await user.hover(container.firstChild as HTMLElement)
    expect(group()).toBeInTheDocument()
    expect(screen.getByText('Mia walk')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Stop Mia walk' }))
    expect(cancelJob).toHaveBeenCalledWith('job-9')
  })

  it('adds MCP jobs to the running count next to a finished pipeline', () => {
    mcpState.current = [mcpJob(), mcpJob({ job_id: 'job-2' })]
    setup({ tabs: [{ id: 't1', label: 'One' }], runStates: { t1: 'done' }, runOutcomes: { t1: 'completed' } })
    expect(screen.getByRole('button', { name: 'Finished · +2 MCP jobs running' })).toBeInTheDocument()
  })

  it('reads the running block and its live status at a glance, without hovering', () => {
    setup({
      tabs: [{ id: 't1', label: 'Car chase' }],
      runStates: { t1: 'running' },
      runtimeInfos: { t1: { blockLabel: 'ref2va', blockDetail: 'step 10/30' } },
    })
    expect(screen.getByRole('button', { name: 'Running · ref2va · step 10/30' })).toBeInTheDocument()
    expect(group()).toBeNull()
  })

  it('reads "Starting…" while the running block has not reported yet', () => {
    setup({ tabs: [{ id: 't1', label: 'Car chase' }], runStates: { t1: 'running' } })
    expect(screen.getByRole('button', { name: 'Running · Starting…' })).toBeInTheDocument()
  })

  it('reads "Checking…" while the preflights run', () => {
    setup({ tabs: [{ id: 't1', label: 'Car chase' }], runStates: { t1: 'running' }, checking: { t1: true } })
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeInTheDocument()
  })

  it('reads "Finished" once the run completed', () => {
    setup({ tabs: [{ id: 't1', label: 'Car chase' }], runStates: { t1: 'done' }, runOutcomes: { t1: 'completed' } })
    expect(screen.getByRole('button', { name: 'Finished' })).toBeInTheDocument()
  })

  it('reads "Blocked" with the block and error a failed run stopped on', () => {
    setup({
      tabs: [{ id: 't1', label: 'Car chase' }],
      runStates: { t1: 'done' },
      runOutcomes: { t1: 'failed' },
      runtimeInfos: { t1: { blockLabel: 'Kling video', blockDetail: 'provider said no' } },
    })
    expect(screen.getByRole('button', { name: 'Blocked · Kling video · provider said no' })).toBeInTheDocument()
  })

  it('reads "Stopped" after a cancelled run', () => {
    setup({ tabs: [{ id: 't1', label: 'Car chase' }], runStates: { t1: 'done' }, runOutcomes: { t1: 'cancelled' } })
    expect(screen.getByRole('button', { name: 'Stopped' })).toBeInTheDocument()
  })

  it('counts other running pipelines when the shown one is not running', () => {
    setup({
      tabs: [{ id: 't1', label: 'One' }, { id: 't2', label: 'Two' }],
      runStates: { t1: 'done', t2: 'running' },
      runOutcomes: { t1: 'completed' },
    })
    expect(screen.getByRole('button', { name: 'Finished · +1 running' })).toBeInTheDocument()
  })

  it('shows only the count when the shown pipeline is idle and others run', () => {
    setup({
      tabs: [{ id: 't1', label: 'One' }, { id: 't2', label: 'Two' }],
      runStates: { t2: 'running' },
    })
    expect(screen.getByRole('button', { name: '1 running' })).toBeInTheDocument()
  })

  it('slides a card open on hover with one row per running pipeline, and closed again on leave', async () => {
    const user = userEvent.setup()
    const { container } = setup({
      tabs: [{ id: 't1', label: 'One' }, { id: 't2', label: 'Two' }],
      runStates: { t1: 'running', t2: 'running' },
      runtimeInfos: {
        t1: { blockLabel: 'Text to Image', blockDetail: 'Generating…' },
        t2: { blockLabel: 'Kling video' },
      },
    })
    const toggle = screen.getByRole('button', { expanded: false })

    await user.hover(container.firstChild as HTMLElement)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(group()).toBeInTheDocument()
    expect(screen.getByText('One')).toBeInTheDocument()
    expect(screen.getByText('Two')).toBeInTheDocument()
    expect(within(group()!).getByText(/Generating…/)).toBeInTheDocument()
    // A block without a detail yet still reads as running.
    expect(within(group()!).getByText(/Kling video/)).toBeInTheDocument()

    await user.unhover(container.firstChild as HTMLElement)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(group()).toBeNull()
  })

  it('opens on keyboard focus, not only on hover', async () => {
    const user = userEvent.setup()
    setup({ tabs: [{ id: 't1', label: 'Car chase' }], runStates: { t1: 'done' }, runOutcomes: { t1: 'completed' } })
    const toggle = screen.getByRole('button', { expanded: false })

    await user.tab()
    expect(toggle).toHaveFocus()
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(group()).toBeInTheDocument()
  })

  it('stays open after a click pins it, and a second click releases it', async () => {
    const user = userEvent.setup()
    const { container } = setup({ tabs: [{ id: 't1', label: 'Car chase' }], runStates: { t1: 'running' } })
    const toggle = screen.getByRole('button', { expanded: false })

    // The click pins it open; leaving the pointer does not close it.
    await user.click(toggle)
    await user.unhover(container.firstChild as HTMLElement)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')

    // A second click unpins. The click re-hovers and re-focuses the pill, so
    // both the pointer and the focus must leave before it closes.
    await user.click(toggle)
    await act(async () => { (document.activeElement as HTMLElement | null)?.blur() })
    await user.unhover(container.firstChild as HTMLElement)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(group()).toBeNull()
  })

  it('switches tabs and cancels a pipeline from the card', async () => {
    const user = userEvent.setup()
    const { container, setActiveTabId, cancelTabPipeline } = setup({
      tabs: [{ id: 't1', label: 'One' }, { id: 't2', label: 'Two' }],
      activeTabId: 't1',
      runStates: { t1: 'running', t2: 'running' },
    })

    await user.hover(container.firstChild as HTMLElement)
    await user.click(screen.getByRole('button', { name: /^Two\b/ }))
    expect(setActiveTabId).toHaveBeenCalledWith('t2')

    await user.click(screen.getByRole('button', { name: 'Stop One' }))
    expect(cancelTabPipeline).toHaveBeenCalledWith('t1')
  })
})