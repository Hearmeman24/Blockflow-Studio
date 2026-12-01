/**
 * Preflights: checks that run when Run is clicked, before any block does. While
 * they run, and after a refusal or a Stop, no block has run and everything the
 * previous run left (block states, outputs, messages, iteration records, saved
 * runs, the last outcome) is as it was.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, renderHook, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { SWRConfig } from 'swr'

const toastMock = vi.hoisted(() => ({ warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('@/lib/api', () => ({
  saveRun: vi.fn(() => Promise.resolve({ ok: true })),
  fetchFlow: vi.fn(),
  fetchFlows: vi.fn(() => Promise.resolve({ ok: true, flows: [] })),
  saveFlowToDisk: vi.fn(),
}))

import { BlockCard } from '@/components/pipeline/block-card'
import { saveRun } from '@/lib/api'
import type { RunEntry } from '@/lib/types'
import { useSessionState } from '@/lib/use-session-state'
import { BlockLayoutProvider, useBlockLayout } from './block-layout-context'
import { savePendingJobRun } from './job-pending'
import { PipelineProvider, usePipeline } from './pipeline-context'
import { PORT_IMAGE, PORT_TEXT, registerBlockDef, type BlockComponentProps } from './registry'
import { clearRunBlockers, setRunBlockers } from './run-blockers'
import { getRunPreflight, useRunPreflight, type RunPreflight } from './run-preflight'
import { PipelineTabsProvider, usePipelineTabs } from './tabs-context'
import { walkBlocks } from './tree-utils'

const CHANGED = 'Pipeline not started: the pipeline changed while it was being checked. Run it again.'

/** Every execution, in order, by block id. */
const executed: string[] = []
const inputsOf = new Map<string, Record<string, unknown>>()
/** Blocks that wait inside execute until released. */
const holding = new Set<string>()
const waiting = new Map<string, () => void>()
const failing = new Set<string>()
const itemsFor = new Map<string, unknown[]>()
/** Every check in order, and how to end each block's latest one. */
const checked: string[] = []
const open = new Map<string, { pass: (messages?: string[]) => void; fail: (error: unknown) => void; signal: AbortSignal }>()
/** Blocks whose checks answer at once. */
const instant = new Map<string, string[]>()
const edit = new Map<string, (value: string) => void>()
const writeResult = new Map<string, (value: string) => void>()

function useTestBlock({ blockId, setOutput, registerExecute }: BlockComponentProps) {
  const [value, setValue] = useSessionState(`block_${blockId}_value`, 'start')
  const [, setResult] = useSessionState(`block_${blockId}_result`, '')
  useEffect(() => {
    edit.set(blockId, setValue)
    writeResult.set(blockId, setResult)
    registerExecute(async (inputs) => {
      executed.push(blockId)
      inputsOf.set(blockId, inputs)
      if (holding.has(blockId)) await new Promise<void>((resolve) => waiting.set(blockId, resolve))
      if (failing.has(blockId)) throw new Error('said no')
      setOutput('text', `${blockId}:${value}`)
    })
  })
}

function PlainBlock(props: BlockComponentProps) {
  useTestBlock(props)
  return null
}

function CheckedBlock(props: BlockComponentProps) {
  useTestBlock(props)
  const { blockId } = props
  useRunPreflight(blockId, (signal) => {
    checked.push(blockId)
    const answer = instant.get(blockId)
    if (answer) return Promise.resolve(answer)
    return new Promise<string[]>((resolve, reject) => {
      open.set(blockId, { pass: (messages = []) => resolve(messages), fail: reject, signal })
    })
  })
  return null
}

/** Registers a check only once its setting says so; the setting is not saved with the flow. */
const setHasCheck = new Map<string, (on: boolean) => void>()
function OptionalCheckBlock(props: BlockComponentProps) {
  useTestBlock(props)
  const [on, setOn] = useSessionState(`block_${props.blockId}_unsaved`, false)
  useEffect(() => { setHasCheck.set(props.blockId, setOn) })
  useRunPreflight(props.blockId, on ? async () => [] : null)
  return null
}

function IterBlock({ blockId, setOutput, registerExecute }: BlockComponentProps) {
  useEffect(() => {
    registerExecute(async () => {
      executed.push(blockId)
      setOutput('text', itemsFor.get(blockId) ?? ['a', 'b'])
    })
  })
  return null
}

beforeAll(() => {
  const base = {
    description: '', size: 'sm' as const, canStart: true,
    inputs: [{ name: 'text', kind: PORT_TEXT, required: false }],
    outputs: [{ name: 'text', kind: PORT_TEXT }, { name: 'image', kind: PORT_IMAGE }],
    configKeys: ['value', 'result'], resultConfigKeys: ['result'],
  }
  registerBlockDef({ ...base, type: 'pf_plain', label: 'Plain', component: PlainBlock })
  registerBlockDef({ ...base, type: 'pf_checked', label: 'Pod', component: CheckedBlock })
  registerBlockDef({ ...base, type: 'pf_optional', label: 'Optional', component: OptionalCheckBlock })
  registerBlockDef({ ...base, type: 'pf_iter', label: 'Iter', iterator: true, iteratorOutput: 'text', configKeys: [], component: IterBlock })
})

type PipelineApi = ReturnType<typeof usePipeline>
const apis = new Map<string, PipelineApi>()
const tabsApi: { current: ReturnType<typeof usePipelineTabs> | null } = { current: null }
const layout: { current: ReturnType<typeof useBlockLayout> | null } = { current: null }

function Canvas({ tabId }: { tabId: string }) {
  const api = usePipeline()
  const blockLayout = useBlockLayout()
  useEffect(() => {
    apis.set(tabId, api)
    layout.current = blockLayout
  })
  return <>{[...walkBlocks(api.pipeline.blocks)].map((block, i) => <BlockCard key={block.id} block={block} displayNumber={String(i + 1)} />)}</>
}

function TabsProbe() {
  const api = usePipelineTabs()
  useEffect(() => { tabsApi.current = api })
  return null
}

const flowJson = (blocks: unknown[]) => JSON.stringify({ name: 'pf', version: 1, schema_version: 6, created_at: '', blocks })

let counter = 0
function renderTabs(flows: Array<unknown[] | null>, ids = flows.map(() => `pf-${++counter}`)) {
  sessionStorage.setItem('pipeline_tabs_v2', JSON.stringify({ tabs: ids.map((id) => ({ id, label: id })), activeTabId: ids[0] }))
  const tree = (shown: string[]) => (
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <PipelineTabsProvider>
        <TabsProbe />
        {shown.map((id) => {
          const flow = flows[ids.indexOf(id)]
          return (
            <PipelineProvider key={id} tabId={id} flowJson={flow ? flowJson(flow) : undefined}>
              <BlockLayoutProvider><Canvas tabId={id} /></BlockLayoutProvider>
            </PipelineProvider>
          )
        })}
      </PipelineTabsProvider>
    </SWRConfig>
  )
  const view = render(tree(ids))
  return { ids, unmount: view.unmount, show: (shown: string[]) => view.rerender(tree(shown)) }
}

/** One tab; returns its id and its block ids in order. */
function renderFlow(blocks: unknown[]): [string, string[]] {
  const { ids: [tab] } = renderTabs([blocks])
  return [tab, blockIds(tab)]
}

const api = (tabId: string) => apis.get(tabId)!
const tabs = () => tabsApi.current!
const blockIds = (tabId: string) => [...walkBlocks(api(tabId).pipeline.blocks)].map((b) => b.id)
const runtime = (tabId: string) => JSON.parse(sessionStorage.getItem(`pipeline_runtime_v2_${tabId}`) ?? 'null')
const isWaiting = (id: string) => waitFor(() => expect(waiting.has(id)).toBe(true))
const isChecking = (id: string) => waitFor(() => expect(open.has(id)).toBe(true))
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)) })

type Opts = { continueFromExisting?: boolean }
function startRun(tab: string, opts?: Opts) {
  let done!: Promise<{ hadError: boolean }>
  act(() => { done = api(tab).runPipeline(opts) })
  return done
}
async function finish(done: Promise<{ hadError: boolean }>) {
  let result!: { hadError: boolean }
  await act(async () => { result = await done })
  return result
}
const run = (tab: string, opts?: Opts) => finish(startRun(tab, opts))
const answer = (id: string, messages: string[] = []) => act(async () => { open.get(id)!.pass(messages) })
const release = (id: string) => act(async () => { waiting.get(id)!() })

/** Everything a check must leave alone. */
function leftByLastRun(tab: string) {
  return structuredClone({
    states: [...api(tab).blockStates],
    stored: runtime(tab),
    iterations: [...api(tab).iterationStates],
    saved: vi.mocked(saveRun).mock.calls.length,
    executed: [...executed],
  })
}
const tabRun = (tab: string) => ({ state: tabs().tabRunStates[tab], outcome: tabs().tabRunOutcomes[tab] })

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  for (const map of [inputsOf, waiting, itemsFor, open, instant, edit, writeResult, setHasCheck, apis]) map.clear()
  holding.clear()
  failing.clear()
  executed.length = 0
  checked.length = 0
  toastMock.error.mockReset()
  vi.mocked(saveRun).mockClear()
})

describe('useRunPreflight', () => {
  it('registers the latest check while mounted, and none for null', async () => {
    const first: RunPreflight = async () => ['first']
    const second: RunPreflight = async () => ['second']
    const hook = renderHook(({ check }: { check: RunPreflight | null }) => useRunPreflight('b1', check), {
      initialProps: { check: first as RunPreflight | null },
    })
    expect(getRunPreflight('b1')).toBe(first)
    hook.rerender({ check: second })
    expect(getRunPreflight('b1')).toBe(second)
    hook.rerender({ check: null })
    expect(getRunPreflight('b1')).toBeUndefined()
    hook.rerender({ check: first })
    hook.unmount()
    expect(getRunPreflight('b1')).toBeUndefined()
  })

  it('follows a block id change, and unmounting an old holder keeps a newer check', () => {
    const mine: RunPreflight = async () => []
    const other: RunPreflight = async () => []
    const hook = renderHook(({ id }) => useRunPreflight(id, mine), { initialProps: { id: 'b1' } })
    hook.rerender({ id: 'b2' })
    expect(getRunPreflight('b1')).toBeUndefined()
    expect(getRunPreflight('b2')).toBe(mine)
    const newer = renderHook(() => useRunPreflight('b2', other))
    hook.unmount()
    expect(getRunPreflight('b2')).toBe(other)
    newer.unmount()
  })
})

describe('a pipeline with no preflight', () => {
  it('starts as before: running, states reset and the first block executing before runPipeline returns', async () => {
    const [tab, [a, b]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_plain' }])
    let sync!: { executed: string[]; stored: unknown }
    let done!: Promise<{ hadError: boolean }>
    act(() => {
      done = api(tab).runPipeline()
      sync = { executed: [...executed], stored: runtime(tab) }
    })
    expect(sync.executed).toEqual([a])
    expect(sync.stored).toMatchObject({ isRunning: true, runningBlockId: a })
    expect(await finish(done)).toEqual({ hadError: false })
    expect(executed).toEqual([a, b])
    expect(saveRun).toHaveBeenCalledTimes(1)
  })

  it('a check on a disabled block, or on one under it, is not one this run has', async () => {
    const [tab, [, , a]] = renderFlow([{ type: 'pf_checked', disabled: true, branches: [[{ type: 'pf_checked' }]] }, { type: 'pf_plain' }])
    act(() => {
      void api(tab).runPipeline()
      expect(executed).toEqual([a])
    })
    await settle()
    expect(checked).toEqual([])
  })
})

describe('passing', () => {
  it('runs nothing until every check passes, then runs as usual', async () => {
    const [tab, [a, b, c]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_checked' }, { type: 'pf_checked' }])
    const before = leftByLastRun(tab)
    const done = startRun(tab)
    expect(checked).toEqual([b, c])
    expect(tabs().tabRunStates[tab]).toBe('running')
    expect(tabs().checkingTabs[tab]).toBe(true)
    expect(api(tab).isRunning).toBe(false)
    await answer(c)
    await settle()
    expect(leftByLastRun(tab)).toEqual(before)

    holding.add(a)
    await answer(b)
    await isWaiting(a)
    expect(tabs().checkingTabs[tab] ?? false).toBe(false)
    expect(runtime(tab)).toMatchObject({ isRunning: true, runningBlockId: a })
    await release(a)
    expect(await finish(done)).toEqual({ hadError: false })
    expect(executed).toEqual([a, b, c])
    expect(checked).toEqual([b, c])
    expect(tabRun(tab)).toEqual({ state: 'done', outcome: 'completed' })
    expect(saveRun).toHaveBeenCalledTimes(1)
    expect(toastMock.error).not.toHaveBeenCalled()
  })

  it('checks blocks in branches', async () => {
    const [tab, [a, branch]] = renderFlow([{ type: 'pf_plain', branches: [[{ type: 'pf_checked' }]] }])
    const done = startRun(tab)
    await answer(branch, ['is missing a model'])
    expect(await finish(done)).toEqual({ hadError: true })
    expect(executed).not.toContain(a)
  })

  it('each run checks again, with a signal of its own', async () => {
    const [tab, [a]] = renderFlow([{ type: 'pf_checked' }])
    const first = startRun(tab)
    const firstSignal = open.get(a)!.signal
    await answer(a)
    await finish(first)
    const second = startRun(tab)
    expect(checked).toEqual([a, a])
    expect(open.get(a)!.signal).not.toBe(firstSignal)
    await answer(a)
    await finish(second)
    expect(executed).toEqual([a, a])
  })
})

describe('refusing', () => {
  it('never runs an earlier block when a later one refuses, and leaves the previous run as it was', async () => {
    const [tab, [iter, gen, pod]] = renderFlow([{ type: 'pf_iter' }, { type: 'pf_plain' }, { type: 'pf_checked' }])
    instant.set(pod, [])
    await run(tab)
    act(() => { api(tab).setBlockStatusMessage(gen, 'a message of the last run') })
    const before = leftByLastRun(tab)
    expect(before.saved).toBe(1)
    expect(tabRun(tab)).toEqual({ state: 'done', outcome: 'completed' })
    expect(api(tab).blockStates.get(iter)?.statusMessage).toBe('2/2 items completed')

    instant.delete(pod)
    const done = startRun(tab)
    expect(leftByLastRun(tab)).toEqual(before)
    await answer(pod, ['is missing wan.safetensors on the pod'])
    expect(await finish(done)).toEqual({ hadError: true })
    expect(leftByLastRun(tab)).toEqual(before)
    expect(tabRun(tab)).toEqual({ state: 'done', outcome: 'completed' })
    expect(tabs().checkingTabs[tab] ?? false).toBe(false)
    expect(toastMock.error.mock.calls).toEqual([
      ['Pipeline not started: "Pod" is missing wan.safetensors on the pod. Fix it, then run again.'],
    ])
    expect(executed.filter((id) => id === iter)).toHaveLength(1)
  })

  it('a refused run keeps the iteration records, so Continue still runs only the failed item', async () => {
    const [tab, [iter, gen, pod]] = renderFlow([{ type: 'pf_iter' }, { type: 'pf_plain' }, { type: 'pf_checked', disabled: true }])
    holding.add(gen)
    const first = startRun(tab)
    await isWaiting(gen)
    await release(gen)
    failing.add(gen)
    await waitFor(() => expect(executed).toEqual([iter, gen, gen]))
    await release(gen)
    await finish(first)
    holding.clear()
    failing.clear()

    act(() => { api(tab).toggleBlockDisabled(pod) })
    instant.set(pod, ['is not ready'])
    await run(tab)
    act(() => { api(tab).toggleBlockDisabled(pod) })
    executed.length = 0
    await run(tab, { continueFromExisting: true })
    expect(executed).toEqual([gen])
    expect(inputsOf.get(gen)).toMatchObject({ text: 'b' })
  })

  it('lists every refusal in one message, after all checks end', async () => {
    const [tab, [a, b, c]] = renderFlow([{ type: 'pf_checked', label: 'First' }, { type: 'pf_checked', label: 'Second' }, { type: 'pf_checked' }])
    const done = startRun(tab)
    await answer(b, ['y', 'z'])
    await answer(c)
    expect(toastMock.error).not.toHaveBeenCalled()
    await answer(a, ['x'])
    await finish(done)
    expect(toastMock.error.mock.calls).toEqual([
      ['Pipeline not started: 2 blocks need attention: "First" x; "Second" y; z. Fix them, then run again.'],
    ])
    expect(executed).toEqual([])
  })

  it.each([
    ['rejects', (id: string) => open.get(id)!.fail(new Error('https://secret-pod.example'))],
    ['is aborted by something other than Stop', (id: string) => open.get(id)!.fail(new DOMException('secret', 'AbortError'))],
    ['answers with something that is not a list', (id: string) => open.get(id)!.pass(null as unknown as string[])],
  ])('a check that %s blocks the run with a fixed message', async (_name, end) => {
    const [tab, [, pod]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_checked' }])
    const done = startRun(tab)
    await act(async () => { end(pod) })
    expect(await finish(done)).toEqual({ hadError: true })
    expect(toastMock.error.mock.calls).toEqual([['Pipeline not started: "Pod" could not be checked. Fix it, then run again.']])
    expect(executed).toEqual([])
    expect(tabRun(tab)).toEqual({ state: 'idle', outcome: null })
  })

  it('a check that throws at once blocks the run the same way', async () => {
    const [tab, [a]] = renderFlow([{ type: 'pf_plain' }])
    renderHook(() => useRunPreflight(a, () => { throw new Error('secret') }))
    expect(await run(tab)).toEqual({ hadError: true })
    expect(toastMock.error.mock.calls).toEqual([['Pipeline not started: "Plain" could not be checked. Fix it, then run again.']])
    expect(executed).toEqual([])
  })

  it('run blockers stop the run before any check is made', async () => {
    const [tab, [a]] = renderFlow([{ type: 'pf_checked' }])
    setRunBlockers(a, ['has no workflow'])
    expect(await run(tab)).toEqual({ hadError: true })
    clearRunBlockers(a)
    expect(checked).toEqual([])
  })

  it('run blockers that appear while checking stop the run, joined with the refusals and without repeats', async () => {
    const [tab, [a, pod]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_checked' }])
    let done = startRun(tab)
    setRunBlockers(a, ['has a broken reference'])
    await answer(pod)
    expect(await finish(done)).toEqual({ hadError: true })
    expect(toastMock.error).toHaveBeenLastCalledWith('Pipeline not started: "Plain" has a broken reference. Fix it, then run again.')

    clearRunBlockers(a)
    done = startRun(tab)
    setRunBlockers(pod, ['has no workflow'])
    await answer(pod, ['has no workflow', 'is missing a model'])
    await finish(done)
    clearRunBlockers(pod)
    expect(toastMock.error).toHaveBeenLastCalledWith('Pipeline not started: "Pod" has no workflow; is missing a model. Fix it, then run again.')
    expect(toastMock.error).toHaveBeenCalledTimes(2)
    expect(executed).toEqual([])
  })
})

describe('while checking', () => {
  it('a double click, Continue and the tab bar\'s Run start nothing more', async () => {
    const [tab, [a, pod]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_checked' }])
    let first!: Promise<{ hadError: boolean }>
    await act(async () => {
      first = api(tab).runPipeline()
      expect(await api(tab).runPipeline()).toEqual({ hadError: false })
    })
    expect(await run(tab, { continueFromExisting: true })).toEqual({ hadError: false })
    await act(async () => {
      tabs().runActivePipeline()
      tabs().continueActivePipeline()
      tabs().startLoop()
    })
    expect(tabs().loopingTabs[tab] ?? false).toBe(false)
    expect(checked).toEqual([pod])
    await answer(pod)
    await finish(first)
    expect(executed).toEqual([a, pod])
  })

  it.each([
    ['pass', (o: { pass: (m?: string[]) => void }) => o.pass()],
    ['refusal', (o: { pass: (m?: string[]) => void }) => o.pass(['too late'])],
    ['failure', (o: { fail: (e: unknown) => void }) => o.fail(new DOMException('stopped', 'AbortError'))],
  ])('Stop ends the check at once, and a late %s does nothing, also once a new run has started', async (_name, late) => {
    const [tab, [a, pod]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_checked' }])
    instant.set(pod, [])
    await run(tab)
    instant.delete(pod)
    const before = leftByLastRun(tab)

    const stopped = startRun(tab)
    const old = open.get(pod)!
    act(() => { tabs().cancelActivePipeline() })
    expect(old.signal.aborted).toBe(true)
    // It does not wait for a check that ignores its signal.
    await finish(stopped)
    expect(tabRun(tab)).toEqual({ state: 'done', outcome: 'completed' })
    expect(leftByLastRun(tab)).toEqual(before)

    const stoppedAgain = startRun(tab)
    const older = open.get(pod)!
    act(() => { api(tab).cancelPipeline() })
    await finish(stoppedAgain)
    await act(async () => { late(older) })
    await settle()
    expect(leftByLastRun(tab)).toEqual(before)

    // A new check, then a new run: the old check touches neither.
    const next = startRun(tab)
    await act(async () => { late(old) })
    await settle()
    expect(tabs().checkingTabs[tab]).toBe(true)
    expect(leftByLastRun(tab)).toEqual(before)
    holding.add(a)
    await answer(pod)
    await isWaiting(a)
    expect(api(tab).isRunning).toBe(true)
    await release(a)
    expect(await finish(next)).toEqual({ hadError: false })
    expect(executed).toEqual([a, pod, a, pod])
    expect(toastMock.error).not.toHaveBeenCalled()
  })

  it('Stop in the same moment as the last pass starts nothing', async () => {
    const [tab, [, pod]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_checked' }])
    const done = startRun(tab)
    await act(async () => {
      open.get(pod)!.pass()
      api(tab).cancelPipeline()
    })
    await finish(done)
    expect(executed).toEqual([])
    expect(tabRun(tab)).toEqual({ state: 'idle', outcome: null })
  })

  it('tabs check and stop separately', async () => {
    const { ids: [one, two] } = renderTabs([[{ type: 'pf_checked' }], [{ type: 'pf_checked' }]])
    const [podOne] = blockIds(one)
    const [podTwo] = blockIds(two)
    const doneOne = startRun(one)
    const doneTwo = startRun(two)
    expect(tabs().checkingTabs).toMatchObject({ [one]: true, [two]: true })
    act(() => { tabs().cancelTabPipeline(one) })
    await finish(doneOne)
    expect(open.get(podOne)!.signal.aborted).toBe(true)
    expect(open.get(podTwo)!.signal.aborted).toBe(false)
    expect(tabs().checkingTabs[two]).toBe(true)
    await answer(podTwo)
    await finish(doneTwo)
    expect(executed).toEqual([podTwo])
  })

  it('closing the tab, or unmounting it, stops its check for good', async () => {
    const { ids: [one, two], show } = renderTabs([[{ type: 'pf_checked' }], [{ type: 'pf_checked' }]])
    const [podOne] = blockIds(one)
    const [podTwo] = blockIds(two)
    const doneOne = startRun(one)
    const doneTwo = startRun(two)
    act(() => { tabs().removeTab(one) })
    act(() => { show([]) })
    expect(open.get(podOne)!.signal.aborted).toBe(true)
    expect(open.get(podTwo)!.signal.aborted).toBe(true)
    await answer(podOne)
    await answer(podTwo)
    await finish(doneOne)
    await finish(doneTwo)
    expect(one in tabs().tabRunStates).toBe(false)
    expect(tabs().checkingTabs).toEqual({})
    expect(tabs().tabRunStates[two]).toBe('idle')
    expect(executed).toEqual([])
    expect(toastMock.error).not.toHaveBeenCalled()
  })

  it('a reload comes back idle with the previous run\'s states, and starts nothing', async () => {
    const first = renderTabs([[{ type: 'pf_plain' }, { type: 'pf_checked' }]])
    const [tab] = first.ids
    const [a, pod] = blockIds(tab)
    instant.set(pod, [])
    await run(tab)
    const before = runtime(tab)
    instant.delete(pod)
    void startRun(tab)
    expect(runtime(tab)).toEqual(before)
    expect(runtime(tab)).toMatchObject({ isRunning: false, runningBlockId: null })
    const late = open.get(pod)!
    // A reload drops the page, so nothing it held may matter: only session storage stays.
    const stored = Object.entries({ ...sessionStorage })
    first.unmount()
    sessionStorage.clear()
    for (const [key, value] of stored) sessionStorage.setItem(key, value)

    executed.length = 0
    renderTabs([null], [tab])
    await act(async () => { late.pass() })
    await settle()
    expect(tabs().tabRunStates[tab]).toBe('idle')
    expect(tabs().checkingTabs[tab] ?? false).toBe(false)
    expect(api(tab).isRunning).toBe(false)
    expect(api(tab).blockStates.get(a)?.status).toBe('completed')
    expect(checked).toEqual([pod, pod])
    expect(executed).toEqual([])
  })
})

describe('a check that starts while a cancelled run unwinds', () => {
  /** A cancelled run on its way out, with a new check already open over it. */
  async function cancelAndCheck() {
    const [tab, [gen, pod]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_checked' }])
    instant.set(pod, [])
    holding.add(gen)
    const old = startRun(tab)
    await isWaiting(gen)
    instant.delete(pod)
    open.delete(pod)
    let next!: Promise<{ hadError: boolean }>
    await act(async () => {
      api(tab).cancelPipeline()
      next = api(tab).runPipeline()
      await old
    })
    return { tab, gen, pod, next }
  }

  it('the old run still ends its own block, and neither starts nor ends the check', async () => {
    const { tab, gen, pod, next } = await cancelAndCheck()
    expect(api(tab).blockStates.get(gen)?.status).toBe('cancelled')
    expect(tabs().checkingTabs[tab]).toBe(true)
    expect(open.get(pod)!.signal.aborted).toBe(false)
    expect(executed).toEqual([gen])
    holding.clear()
    await answer(pod)
    expect(await finish(next)).toEqual({ hadError: false })
    expect(executed).toEqual([gen, gen, pod])
    expect(tabRun(tab)).toEqual({ state: 'done', outcome: 'completed' })
  })

  it('a refusal or a Stop leaves the old run cancelled, with no block left running', async () => {
    const { tab, gen, pod, next } = await cancelAndCheck()
    await answer(pod, ['is not ready'])
    expect(await finish(next)).toEqual({ hadError: true })
    expect(tabRun(tab)).toEqual({ state: 'done', outcome: 'cancelled' })
    expect(api(tab).blockStates.get(gen)?.status).toBe('cancelled')
  })

  it('a check stopped before the old run unwinds still lets that run end its own block', async () => {
    const [tab, [gen, pod]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_checked' }])
    instant.set(pod, [])
    holding.add(gen)
    const old = startRun(tab)
    await isWaiting(gen)
    instant.delete(pod)
    await act(async () => {
      api(tab).cancelPipeline()
      const next = api(tab).runPipeline()
      api(tab).cancelPipeline()
      await Promise.all([old, next])
    })
    expect(api(tab).blockStates.get(gen)?.status).toBe('cancelled')
    expect(tabRun(tab)).toEqual({ state: 'done', outcome: 'cancelled' })
  })
})

it('blocks left running by a stopped resume are still ended when a check starts at once', async () => {
  const tab = `pf-${++counter}`
  sessionStorage.setItem(`pipeline_v2_${tab}`, JSON.stringify({
    id: 'default', blocks: [{ id: 'left-running', type: 'pf_plain' }, { id: 'left-pod', type: 'pf_checked' }],
  }))
  sessionStorage.setItem(`pipeline_runtime_v2_${tab}`, JSON.stringify({
    blockStates: [['left-running', { status: 'running', outputs: {} }]], isRunning: true, runningBlockId: 'left-running',
  }))
  savePendingJobRun('left-running', { kind: 'generation', total: 1, submissionFailures: 0, submitted: [{ idx: 0, jobId: 'j' }], startedAt: 1 })
  renderTabs([null], [tab])
  await waitFor(() => expect(tabs().tabRunStates[tab]).toBe('running'))
  let done!: Promise<{ hadError: boolean }>
  act(() => {
    api(tab).cancelPipeline()
    done = api(tab).runPipeline()
  })
  await settle()
  await answer('left-pod', ['is not ready'])
  await finish(done)
  expect(api(tab).blockStates.get('left-running')?.status).toBe('cancelled')
  expect(executed).toEqual([])
})

describe('edits while checking', () => {
  const flow = [
    { type: 'pf_plain' },
    { type: 'pf_plain', branches: [[{ type: 'pf_plain' }]] },
    { type: 'pf_checked' },
    { type: 'pf_plain', disabled: true },
  ]
  type Ids = string[]
  const edits: Array<[string, (tab: string, ids: Ids) => void]> = [
    ['the checked block\'s settings change', (_tab, ids) => edit.get(ids[3])!('new')],
    ['another block\'s settings change', (_tab, ids) => edit.get(ids[0])!('new')],
    ['a branch block\'s settings change', (_tab, ids) => edit.get(ids[2])!('new')],
    ['a source is chosen', (tab, ids) => api(tab).setBlockSource(ids[3], 'text', ids[0])],
    ['a source mode changes', (tab, ids) => api(tab).setBlockSourceMode(ids[3], 'text', 'all')],
    ['a block is added before the others', (tab) => { api(tab).addBlock('pf_plain', 0) }],
    ['a block is added at the end', (tab) => { api(tab).addBlock('pf_plain') }],
    ['a block is added to a branch', (tab, ids) => { api(tab).addBlockToBranch(ids[1], 0, 'pf_plain') }],
    ['a block with a check of its own is added', (tab) => { api(tab).addBlock('pf_checked') }],
    ['another block is removed', (tab, ids) => api(tab).removeBlock(ids[0])],
    ['the checked block is removed', (tab, ids) => api(tab).removeBlock(ids[3])],
    ['a branch is removed', (tab, ids) => api(tab).removeBranch(ids[1], 0)],
    ['the checked block is disabled', (tab, ids) => api(tab).toggleBlockDisabled(ids[3])],
    ['another block is disabled', (tab, ids) => api(tab).toggleBlockDisabled(ids[1])],
    ['a block is enabled', (tab, ids) => api(tab).toggleBlockDisabled(ids[4])],
    ['another flow is opened', (tab) => { api(tab).importFlowJson(flowJson([{ type: 'pf_plain' }])) }],
  ]

  it.each(edits)('do not start the run when %s', async (_name, change) => {
    const [tab, ids] = renderFlow(flow)
    const done = startRun(tab)
    const check = open.get(ids[3])!
    act(() => change(tab, ids))
    await act(async () => { check.pass() })
    expect(await finish(done)).toEqual({ hadError: true })
    expect(toastMock.error.mock.calls).toEqual([[CHANGED]])
    expect(executed).toEqual([])
    expect(tabRun(tab)).toEqual({ state: 'idle', outcome: null })
    expect(api(tab).isRunning).toBe(false)
    expect(saveRun).not.toHaveBeenCalled()
  })

  const harmless: Array<[string, (tab: string, ids: Ids) => void]> = [
    ['a label changes', (tab, ids) => api(tab).setBlockLabel(ids[0], 'Renamed')],
    ['a block is selected', (tab, ids) => api(tab).setSelectedBlockId(ids[0])],
    ['the canvas layout changes', () => layout.current!.reduceAll()],
    ['an empty branch is added', (tab, ids) => api(tab).addBranch(ids[0])],
    ['a disabled block is removed', (tab, ids) => api(tab).removeBlock(ids[4])],
    ['a block writes its own result', (_tab, ids) => writeResult.get(ids[0])!('written')],
    ['a setting changes and is changed back', (_tab, ids) => { edit.get(ids[0])!('new'); edit.get(ids[0])!('start') }],
    ['a source is chosen and cleared again', (tab, ids) => {
      api(tab).setBlockSource(ids[3], 'text', ids[0])
      api(tab).clearBlockSource(ids[3], 'text')
    }],
  ]

  it.each(harmless)('start the run when only %s', async (_name, change) => {
    const [tab, ids] = renderFlow(flow)
    const done = startRun(tab)
    act(() => change(tab, ids))
    await answer(ids[3])
    expect(await finish(done)).toEqual({ hadError: false })
    expect([...executed].sort()).toEqual(ids.slice(0, 4).sort())
    expect(toastMock.error).not.toHaveBeenCalled()
  })

  it('a refusal still counts when another block changed, but not when its own block did', async () => {
    const [tab, [a, pod]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_checked' }])
    let done = startRun(tab)
    act(() => edit.get(a)!('new'))
    await answer(pod, ['is not ready'])
    await finish(done)
    expect(toastMock.error).toHaveBeenLastCalledWith('Pipeline not started: "Pod" is not ready. Fix it, then run again.')

    done = startRun(tab)
    act(() => edit.get(pod)!('new'))
    await answer(pod, ['is not ready'])
    await finish(done)
    expect(toastMock.error).toHaveBeenLastCalledWith(CHANGED)
    expect(toastMock.error).toHaveBeenCalledTimes(2)
    expect(executed).toEqual([])
  })

  it('a block that starts or stops having a check meanwhile needs another run', async () => {
    const [tab, [optional, pod]] = renderFlow([{ type: 'pf_optional' }, { type: 'pf_checked' }])
    let done = startRun(tab)
    act(() => setHasCheck.get(optional)!(true))
    await answer(pod)
    expect(await finish(done)).toEqual({ hadError: true })
    expect(toastMock.error.mock.calls).toEqual([[CHANGED]])

    done = startRun(tab)
    act(() => setHasCheck.get(optional)!(false))
    await answer(pod)
    expect(await finish(done)).toEqual({ hadError: true })
    expect(toastMock.error.mock.calls).toEqual([[CHANGED], [CHANGED]])
    expect(executed).toEqual([])
  })

  it('a block added while checking that has no type blocks the run as unsupported', async () => {
    const [tab, [pod]] = renderFlow([{ type: 'pf_checked' }])
    const done = startRun(tab)
    act(() => { api(tab).importFlowJson(flowJson([{ type: 'comfyGen' }])) })
    await act(async () => { open.get(pod)!.pass() })
    expect(await finish(done)).toEqual({ hadError: true })
    expect(toastMock.error.mock.calls).toEqual([
      ['Pipeline not started: "ComfyUI Gen" is no longer supported. Remove or disable it, then run again.'],
    ])
  })

  it('a new output hint that changes what a block reads stops the run; one that does not lets it start with the new hint', async () => {
    const [tab, [first, second, pod]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_plain' }, { type: 'pf_checked' }])
    let done = startRun(tab)
    // The second block now gives only its image, so the last one reads the first block's text.
    act(() => { api(tab).setOutputHint(second, 'image') })
    await answer(pod)
    expect(await finish(done)).toEqual({ hadError: true })
    expect(toastMock.error.mock.calls).toEqual([[CHANGED]])

    done = startRun(tab)
    act(() => { api(tab).setOutputHint(pod, 'text') })
    await answer(pod)
    expect(await finish(done)).toEqual({ hadError: false })
    expect(inputsOf.get(pod)).toEqual({ text: `${first}:start` })
  })
})

describe('Continue', () => {
  it('skips the checks of blocks it keeps, and then starts as it does today', async () => {
    const [tab, [pod, gen]] = renderFlow([{ type: 'pf_checked' }, { type: 'pf_plain' }])
    instant.set(pod, [])
    failing.add(gen)
    await run(tab)
    failing.clear()
    checked.length = 0
    executed.length = 0
    act(() => {
      void api(tab).runPipeline({ continueFromExisting: true })
      expect(executed).toEqual([gen])
    })
    await settle()
    expect(checked).toEqual([])
  })

  it('checks the blocks it runs, also under one it keeps, and a refusal keeps every state', async () => {
    const [tab, [kept, pod]] = renderFlow([{ type: 'pf_checked', branches: [[{ type: 'pf_checked' }]] }])
    instant.set(kept, []).set(pod, [])
    failing.add(pod)
    await run(tab)
    failing.clear()
    const before = leftByLastRun(tab)
    expect(before.states.map(([, state]) => state.status)).toEqual(['completed', 'error'])
    checked.length = 0

    instant.set(pod, ['is not ready'])
    expect(await run(tab, { continueFromExisting: true })).toEqual({ hadError: true })
    expect(checked).toEqual([pod])
    expect(leftByLastRun(tab)).toEqual(before)
    expect(tabRun(tab)).toEqual({ state: 'done', outcome: 'failed' })

    instant.set(pod, [])
    executed.length = 0
    expect(await run(tab, { continueFromExisting: true })).toEqual({ hadError: false })
    expect(executed).toEqual([pod])
  })

  it('a completed block with no outputs runs again, so it is checked', async () => {
    const [tab, [pod]] = renderFlow([{ type: 'pf_checked' }])
    act(() => { api(tab).setBlockStatus(pod, 'completed') })
    const done = startRun(tab, { continueFromExisting: true })
    expect(checked).toEqual([pod])
    await answer(pod)
    await finish(done)
    expect(executed).toEqual([pod])
  })

  it('a kept iterator with unfinished items runs its completed blocks again, so they are checked', async () => {
    const [tab, [iter, pod, gen]] = renderFlow([{ type: 'pf_iter' }, { type: 'pf_checked' }, { type: 'pf_plain' }])
    instant.set(pod, [])
    holding.add(gen)
    const first = startRun(tab)
    await isWaiting(gen)
    failing.add(gen)
    await release(gen)
    await waitFor(() => expect(executed.filter((id) => id === gen)).toHaveLength(2))
    failing.clear()
    await release(gen)
    await finish(first)
    holding.clear()
    expect(api(tab).blockStates.get(pod)?.status).toBe('completed')
    expect(api(tab).blockStates.get(gen)?.status).toBe('completed')

    checked.length = 0
    executed.length = 0
    instant.set(pod, ['is not ready'])
    expect(await run(tab, { continueFromExisting: true })).toEqual({ hadError: true })
    expect(checked).toEqual([pod])
    expect(executed).toEqual([])

    instant.set(pod, [])
    expect(await run(tab, { continueFromExisting: true })).toEqual({ hadError: false })
    expect(executed).toEqual([pod, gen])

    // Every item is complete now: nothing runs again, so nothing is checked.
    checked.length = 0
    executed.length = 0
    await run(tab, { continueFromExisting: true })
    expect([checked, executed, iter]).toEqual([[], [], iter])
  })

  it('an iterator that runs may run the completed blocks after it once per item, so they are checked', async () => {
    const [tab, [pod]] = renderFlow([{ type: 'pf_checked' }])
    instant.set(pod, [])
    await run(tab)
    let iter = ''
    act(() => { iter = api(tab).addBlock('pf_iter', 0) })
    checked.length = 0
    executed.length = 0
    instant.set(pod, ['is not ready'])
    expect(await run(tab, { continueFromExisting: true })).toEqual({ hadError: true })
    expect(executed).toEqual([])

    instant.set(pod, [])
    expect(await run(tab, { continueFromExisting: true })).toEqual({ hadError: false })
    expect(executed).toEqual([iter, pod, pod])
  })

  it('edits of a block it keeps do not stop it, but disabling one that feeds a block it runs does', async () => {
    const [tab, [kept, pod]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_checked' }])
    instant.set(pod, [])
    failing.add(pod)
    await run(tab)
    failing.clear()
    instant.delete(pod)
    executed.length = 0

    let done = startRun(tab, { continueFromExisting: true })
    act(() => { api(tab).toggleBlockDisabled(kept) })
    await answer(pod)
    expect(await finish(done)).toEqual({ hadError: true })
    expect(toastMock.error.mock.calls).toEqual([[CHANGED]])
    act(() => { api(tab).toggleBlockDisabled(kept) })

    done = startRun(tab, { continueFromExisting: true })
    act(() => edit.get(kept)!('new'))
    await answer(pod)
    expect(await finish(done)).toEqual({ hadError: false })
    expect(executed).toEqual([pod])
  })

  it('a kept block reset while checking would run unchecked, so the run does not start', async () => {
    const [tab, [kept, pod]] = renderFlow([{ type: 'pf_checked' }, { type: 'pf_checked' }])
    instant.set(kept, []).set(pod, [])
    failing.add(pod)
    await run(tab)
    failing.clear()
    instant.delete(pod)
    executed.length = 0
    const done = startRun(tab, { continueFromExisting: true })
    act(() => { api(tab).resetRuntimeFromBlock(kept) })
    await answer(pod)
    expect(await finish(done)).toEqual({ hadError: true })
    expect(executed).toEqual([])
    expect(toastMock.error.mock.calls).toEqual([[CHANGED]])
  })
})

describe('loop mode', () => {
  it('checks before every run, and a refusal stops the loop', async () => {
    const [tab, [gen, pod]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_checked' }])
    act(() => { void tabs().startLoop() })
    await isChecking(pod)
    expect(tabs().loopingTabs[tab]).toBe(true)
    expect(executed).toEqual([])
    const first = open.get(pod)!
    await answer(pod)
    await waitFor(() => expect(open.get(pod)).not.toBe(first))
    expect(executed).toEqual([gen, pod])
    expect(tabs().loopIterations[tab]).toBe(2)

    await answer(pod, ['is not ready'])
    await waitFor(() => expect(tabs().loopingTabs[tab] ?? false).toBe(false))
    await settle()
    expect(executed).toEqual([gen, pod])
    expect(checked).toEqual([pod, pod])
    expect(tabRun(tab)).toEqual({ state: 'done', outcome: 'completed' })
    expect(toastMock.error).toHaveBeenCalledTimes(1)
  })

  it('a loop started after a cancelled run checks and goes on', async () => {
    const [tab, [gen, pod]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_checked' }])
    instant.set(pod, [])
    holding.add(gen)
    const first = startRun(tab)
    await isWaiting(gen)
    act(() => { api(tab).cancelPipeline() })
    await finish(first)
    expect(tabRun(tab)).toEqual({ state: 'done', outcome: 'cancelled' })

    instant.delete(pod)
    act(() => { void tabs().startLoop() })
    await isChecking(pod)
    await settle()
    expect(tabs().loopingTabs[tab]).toBe(true)
    act(() => { tabs().cancelActivePipeline() })
    await settle()
  })

  it.each([
    ['the tab bar', (tab: string) => tabs().cancelTabPipeline(tab)],
    ['anything else', (tab: string) => api(tab).cancelPipeline()],
  ])('Stop from %s while a later iteration checks ends the loop', async (_name, stop) => {
    const [tab, [gen, pod]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_checked' }])
    act(() => { void tabs().startLoop() })
    await isChecking(pod)
    const first = open.get(pod)!
    await answer(pod)
    await waitFor(() => expect(open.get(pod)).not.toBe(first))
    act(() => stop(tab))
    await settle()
    expect(tabs().loopingTabs[tab] ?? false).toBe(false)
    expect(tabs().tabRunStates[tab]).toBe('done')
    expect(checked).toEqual([pod, pod])
    expect(executed).toEqual([gen, pod])
  })
})

it('a saved run holds the settings and blocks as they are when it starts, after the checks', async () => {
  const [tab, [gen, pod]] = renderFlow([{ type: 'pf_plain' }, { type: 'pf_checked' }])
  const done = startRun(tab)
  act(() => { api(tab).setBlockLabel(gen, 'Renamed while checking') })
  await answer(pod)
  await finish(done)
  const saved = vi.mocked(saveRun).mock.calls[0][0] as RunEntry
  expect(saved.block_results.map((b) => b.block_label)).toEqual(['Renamed while checking', 'Pod'])
})
