/**
 * The floating run-status widget. While at least one pipeline runs it is a
 * small pill next to the canvas Recenter button counting the running
 * pipelines; it slides open on hover, keyboard focus or a click that pins it,
 * showing each running pipeline's name, its current block and the block's
 * live status.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { tabsCtx } = vi.hoisted(() => ({
  tabsCtx: { current: null as null | Record<string, unknown> },
}))

vi.mock('@/lib/pipeline/tabs-context', () => ({
  usePipelineTabs: () => tabsCtx.current,
}))

import { JobManager } from './job-manager'

type Tab = { id: string; label: string }

function setup(opts: {
  tabs?: Tab[]
  activeTabId?: string
  runStates?: Record<string, string>
  runtimeInfos?: Record<string, { runningBlockLabel?: string; statusMessage?: string }>
}) {
  const setActiveTabId = vi.fn()
  const cancelTabPipeline = vi.fn()
  tabsCtx.current = {
    tabs: opts.tabs ?? [],
    activeTabId: opts.activeTabId ?? 't1',
    tabRunStates: opts.runStates ?? {},
    tabRuntimeInfos: opts.runtimeInfos ?? {},
    setActiveTabId,
    cancelTabPipeline,
  }
  const utils = render(<JobManager />)
  return { ...utils, setActiveTabId, cancelTabPipeline }
}

const group = () => screen.queryByRole('group', { name: 'Running pipelines' })

beforeEach(() => {
  tabsCtx.current = null
})

describe('JobManager', () => {
  it('stays hidden while no pipeline is running', () => {
    const { container } = setup({ tabs: [{ id: 't1', label: 'One' }] })
    expect(container).toBeEmptyDOMElement()
  })

  it('shows a small pill counting the running pipeline while one runs, closed until opened', () => {
    setup({ tabs: [{ id: 't1', label: 'Car chase' }], runStates: { t1: 'running' } })
    const pill = screen.getByRole('button', { name: '1 pipeline running' })
    expect(pill).toBeInTheDocument()
    expect(pill).toHaveAttribute('aria-expanded', 'false')
    // The pipeline name only becomes reachable in the card that opens on hover.
    expect(screen.queryByRole('button', { name: /^Car chase\b/ })).toBeNull()
    expect(group()).toBeNull()
  })

  it('counts the pipelines when more than one runs', () => {
    setup({
      tabs: [{ id: 't1', label: 'One' }, { id: 't2', label: 'Two' }],
      runStates: { t1: 'running', t2: 'running' },
    })
    expect(screen.getByRole('button', { name: '2 pipelines running' })).toBeInTheDocument()
  })

  it('slides open on hover with each pipeline, its running block and status, and closed again on leave', async () => {
    const user = userEvent.setup()
    const { container } = setup({
      tabs: [{ id: 't1', label: 'Car chase' }],
      runStates: { t1: 'running' },
      runtimeInfos: { t1: { runningBlockLabel: 'Text to Image', statusMessage: 'Generating video…' } },
    })
    const pill = screen.getByRole('button', { name: '1 pipeline running' })

    await user.hover(container.firstChild as HTMLElement)
    expect(pill).toHaveAttribute('aria-expanded', 'true')
    expect(group()).toBeInTheDocument()
    expect(screen.getByText('Car chase')).toBeInTheDocument()
    expect(screen.getByText('Text to Image')).toBeInTheDocument()
    expect(screen.getByText('Generating video…')).toBeInTheDocument()

    await user.unhover(container.firstChild as HTMLElement)
    expect(pill).toHaveAttribute('aria-expanded', 'false')
    expect(group()).toBeNull()
  })

  it('opens on keyboard focus, not only on hover', async () => {
    const user = userEvent.setup()
    setup({ tabs: [{ id: 't1', label: 'Car chase' }], runStates: { t1: 'running' } })
    const pill = screen.getByRole('button', { name: '1 pipeline running' })

    await user.tab()
    expect(pill).toHaveFocus()
    expect(pill).toHaveAttribute('aria-expanded', 'true')
    expect(group()).toBeInTheDocument()
  })

  it('stays open after a click pins it, and a second click releases it', async () => {
    const user = userEvent.setup()
    const { container } = setup({ tabs: [{ id: 't1', label: 'Car chase' }], runStates: { t1: 'running' } })
    const pill = screen.getByRole('button', { name: '1 pipeline running' })

    // The click pins it open; leaving the pointer does not close it.
    await user.click(pill)
    await user.unhover(container.firstChild as HTMLElement)
    expect(pill).toHaveAttribute('aria-expanded', 'true')

    // A second click unpins. The click re-hovers and re-focuses the pill, so
    // both the pointer and the focus must leave before it closes.
    await user.click(pill)
    await act(async () => { (document.activeElement as HTMLElement | null)?.blur() })
    await user.unhover(container.firstChild as HTMLElement)
    expect(pill).toHaveAttribute('aria-expanded', 'false')
    expect(group()).toBeNull()
  })

  it('lists every running pipeline with its current block, switches tabs and cancels on click', async () => {
    const user = userEvent.setup()
    const { container, setActiveTabId, cancelTabPipeline } = setup({
      tabs: [{ id: 't1', label: 'One' }, { id: 't2', label: 'Two' }],
      activeTabId: 't1',
      runStates: { t1: 'running', t2: 'running' },
      runtimeInfos: {
        t1: { runningBlockLabel: 'Text to Image', statusMessage: 'Generating…' },
        t2: { runningBlockLabel: 'Kling video' },
      },
    })

    await user.hover(container.firstChild as HTMLElement)
    expect(group()).toBeInTheDocument()
    expect(screen.getByText('One')).toBeInTheDocument()
    expect(screen.getByText('Two')).toBeInTheDocument()
    expect(screen.getByText('Generating…')).toBeInTheDocument()
    // A block without a status message yet still reads as running.
    expect(screen.getByText(/Kling video/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /^Two\b/ }))
    expect(setActiveTabId).toHaveBeenCalledWith('t2')

    await user.click(screen.getByRole('button', { name: 'Stop One' }))
    expect(cancelTabPipeline).toHaveBeenCalledWith('t1')
  })

  it('reads "Starting…" for a running pipeline whose block has not reported yet', async () => {
    const user = userEvent.setup()
    const { container } = setup({ tabs: [{ id: 't1', label: 'Car chase' }], runStates: { t1: 'running' } })

    await user.hover(container.firstChild as HTMLElement)
    expect(screen.getByText('Starting…')).toBeInTheDocument()
  })
})