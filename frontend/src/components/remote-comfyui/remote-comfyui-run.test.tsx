/**
 * Running the Remote ComfyUI block: one submit, live progress, every way a run
 * ends, reloads, and a connection that changes meanwhile. The last part runs
 * whole pipelines through the real runner and block cards.
 */
import { useEffect } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

vi.mock('sonner', () => ({ toast: { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  saveRun: vi.fn(() => Promise.resolve({ ok: true })),
}))

import '@/components/pipeline/custom_blocks/_register'
import { toast } from 'sonner'
import { BlockCard } from '@/components/pipeline/block-card'
import { saveRun } from '@/lib/api'
import { runOutputs, runPrompt, runSettings } from '@/lib/artifacts/run-media'
import { CATALOG_BOTH } from '@/lib/byok/__fixtures__'
import { BlockLayoutProvider } from '@/lib/pipeline/block-layout-context'
import { savePendingJobRun } from '@/lib/pipeline/job-pending'
import { abortAllActivePolls } from '@/lib/pipeline/job-poller'
import { PipelineProvider, usePipeline } from '@/lib/pipeline/pipeline-context'
import { getBlockDef } from '@/lib/pipeline/registry'
import { getRunBlockers } from '@/lib/pipeline/run-blockers'
import { PipelineTabsProvider } from '@/lib/pipeline/tabs-context'
import { walkBlocks } from '@/lib/pipeline/tree-utils'
import type { RunEntry } from '@/lib/types'
import { blockProps, jobSnapshot, latestExecute } from '@/test-utils/byok-harness'
import {
  DONE, I2V, NONE, RUN, SAME_LABEL, fakeEvents, held, json, remoteBackend, remoteJob, renderRemote,
  type RemoteBackend,
} from '@/test-utils/remote-comfyui-harness'

const IMAGE = { kind: 'image-ref', local: '/outputs/a.png' }
const save = (key: string, value: unknown) => localStorage.setItem(`block_rc_${key}`, JSON.stringify(value))
const Component = () => getBlockDef('remoteComfyui')!.component
const VIDEO = '/outputs/remote_comfyui/job-1_1.mp4'

let api: RemoteBackend
let events: ReturnType<typeof fakeEvents>

beforeEach(() => {
  localStorage.clear()
  localStorage.clear()
  api = remoteBackend()
  events = fakeEvents()
  save('workflow_id', 'i2v')
  save('prompt', 'A fox')
})

afterEach(() => {
  cleanup()
  abortAllActivePolls() // a poll left by a failed test would be joined by the next one
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.mocked(saveRun).mockClear()
  vi.mocked(toast.error).mockClear()
})

function pendingJob(jobId = 'job-1') {
  savePendingJobRun('rc', {
    kind: 'generation', total: 1, submissionFailures: 0, submitted: [{ idx: 0, jobId }], startedAt: Date.now(),
  })
}

async function renderReady() {
  const props = blockProps('rc')
  props.hasUpstreamProducer = vi.fn((...args: unknown[]) => args[0] === 'image')
  const view = renderRemote(Component(), props)
  await screen.findByText('Ready')
  return { props, ...view }
}

type Props = ReturnType<typeof blockProps>

/** Start a run as the pipeline does. `end` is how it settles: 'done' or its error. */
function start(props: Props, inputs: Record<string, unknown> = { image: IMAGE }) {
  const controller = new AbortController()
  let promise!: Promise<unknown>
  act(() => {
    promise = latestExecute(props)(inputs, controller.signal)
  })
  const end = promise.then(() => 'done' as const, (err: Error) => err)
  return { controller, end, settle: () => act(async () => { await end }) }
}

const submitted = () => waitFor(() => expect(api.jobs).toHaveLength(1))

describe('a run', () => {
  it('sends what is on screen, with the pod and digest of the list it came from, and gives the video', async () => {
    const { props } = await renderReady()
    for (let i = 0; i < 2; i++) fireEvent.click(screen.getByRole('button', { name: 'Longer' }))
    const run = start(props)
    await submitted()
    expect(api.runs).toEqual([{
      workflow_id: 'i2v', pod: 'pod-a', digest: 'i2v-1', inputs: { prompt: 'A fox', image: '/outputs/a.png' },
      settings: { aspect_ratio: '9:16', duration: 7, seed: null }, loras: [], client_request_id: expect.stringMatching(/^blk-/),
    }])
    api.update(DONE)
    await run.settle()
    expect(await run.end).toBe('done')
    expect(props.setOutput).toHaveBeenCalledWith('video', {
      kind: 'video-ref', local: VIDEO,
      meta: { job_id: 'job-1', provider: 'remote_comfyui', model: 'i2v', cost: null },
    })
    expect(props.setOutput).toHaveBeenCalledWith('metadata', expect.objectContaining({
      job_id: 'job-1', prompt: 'A fox', settings: { aspect_ratio: '9:16', duration: 7, seed: 4242 },
    }))
    // The seed that was used is recorded, and the block stays on random.
    expect(screen.getByLabelText('Seed: Random')).toBeInTheDocument()
  })

  it('reads the inputs it is given, and a second run is a new job', async () => {
    const { props } = await renderReady()
    const first = start(props)
    await submitted()
    api.update(DONE)
    await first.settle()
    const second = start(props, { image: { ...IMAGE, local: '/outputs/b.png' } })
    await waitFor(() => expect(api.jobs).toHaveLength(2))
    api.update(DONE, 'job-2')
    await second.settle()
    expect(api.runs.map((r) => r.inputs.image)).toEqual(['/outputs/a.png', '/outputs/b.png'])
    expect(api.runs[0].client_request_id).not.toBe(api.runs[1].client_request_id)
  })

  it.each([
    ['none', {}, /needs an image, and none arrived/],
    ['two', { image: [IMAGE, { ...IMAGE, local: '/outputs/b.png' }] }, /takes 1 image, and 2 arrived/],
  ])('stops before anything is sent when %s of the image arrives', async (_name, inputs, message) => {
    const { props } = await renderReady()
    const run = start(props, inputs)
    await run.settle()
    expect(((await run.end) as Error).message).toMatch(message)
    expect(api.runs).toEqual([])
  })

  it('a job without a video fails the run', async () => {
    const { props } = await renderReady()
    const run = start(props)
    await submitted()
    api.update({ ...DONE, outputs: [] })
    await run.settle()
    expect(((await run.end) as Error).message).toMatch(/without a video/)
  })
})

describe('progress', () => {
  it('shows the stage live, and a bar for the current step only when it has a count', async () => {
    const { props } = await renderReady()
    const run = start(props)
    await submitted()
    await waitFor(() => expect(events.open()).toBe(1))
    const show = (over: Parameters<typeof api.update>[0]) => act(() => events.emit(api.update(over)))

    show({ message: 'Queued in ComfyUI', progress: null })
    expect(screen.getByText('Queued in ComfyUI')).toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).toBeNull()

    show({ message: 'Sampling 4/8', progress: 0.5 })
    expect(screen.getAllByText('Sampling 4/8')).toHaveLength(1)
    const bar = screen.getByRole('progressbar', { name: /Sampling/ })
    expect(bar).toHaveAttribute('aria-valuenow', '50')
    expect(bar).toHaveAttribute('aria-valuetext', 'Sampling 4/8') // not "50%", which would read as the whole job
    expect(bar.className).toContain('motion-reduce:transition-none')

    show({ message: 'Saving video', progress: null })
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(document.body.textContent).not.toContain('%')
    for (const [text] of props.setStatusMessage.mock.calls) expect(text ?? '').not.toContain('%')

    act(() => events.emit(remoteJob({}, { message: 'Sampling 1/8', progress: 0.1, updated_at: 0 })))
    expect(screen.queryByText('Sampling 1/8')).toBeNull() // an older update

    act(() => { api.update(DONE) })
    await run.settle()
    expect(events.open()).toBe(0)
    expect(screen.queryByText('Saving video')).toBeNull()
  })

  it('falls back to polling without the event stream', async () => {
    vi.stubGlobal('EventSource', undefined)
    const { props } = await renderReady()
    const run = start(props)
    await submitted()
    api.update({ message: 'Sampling 2/8', progress: 0.25 })
    expect(await screen.findByText('Sampling 2/8', {}, { timeout: 4000 })).toBeInTheDocument()
    api.update(DONE)
    await run.settle()
    expect(await run.end).toBe('done')
  })

  it('closes the stream when the block goes away', async () => {
    const { props, unmount } = await renderReady()
    const run = start(props)
    await submitted()
    await waitFor(() => expect(events.open()).toBe(1))
    unmount()
    expect(events.open()).toBe(0)
    run.controller.abort()
    await run.end
  })
})

describe('refusals', () => {
  const refuse = async (body: Record<string, unknown>, status: number) => {
    api.onRun = () => json({ ok: false, issues: [], ...body }, status)
    const view = await renderReady()
    const run = start(view.props)
    await run.settle()
    return { ...view, error: (await run.end) as Error }
  }
  const issue = (field: string, message: string) => ({ field, message, code: 'x', severity: 'error' })

  it('a problem with a field is shown next to it and nowhere else, until that field changes', async () => {
    const { error } = await refuse({
      kind: 'validation', error: 'Too long. No words. Bad file.',
      issues: [issue('settings.duration', 'Too long.'), issue('inputs.prompt', 'No words.'), issue('inputs.image', 'Bad file.')],
    }, 422)
    for (const text of ['Too long.', 'No words.', 'Bad file.']) {
      expect(screen.getAllByText(text)).toHaveLength(1)
      expect(error.message).not.toContain(text)
    }
    const duration = screen.getByLabelText(/^Duration:/)
    expect(duration).toHaveAccessibleDescription('Too long.')
    expect(screen.getByLabelText('Prompt')).toHaveAccessibleDescription('No words.')
    expect(within(duration).getByTestId('chip-invalid')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Longer' }))
    expect(within(duration).queryByTestId('chip-invalid')).toBeNull()
    expect(screen.queryByText('Too long.')).toBeNull()
    expect(screen.getByText('No words.')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Words' } })
    expect(screen.queryByText('No words.')).toBeNull()
    expect(screen.getByText('Bad file.')).toBeInTheDocument()
  })

  it('a problem without a field is only in the error the block card shows', async () => {
    const { error } = await refuse({
      kind: 'validation', error: 'All.', issues: [issue('workflow_id', 'Choose a workflow.'), issue('settings.duration', 'Too long.')],
    }, 422)
    expect(error.message).toContain('Choose a workflow.')
    expect(error.message).not.toContain('Too long.')
    expect(screen.queryByText(/Choose a workflow\./)).toBeNull()
    expect(screen.getAllByText('Too long.')).toHaveLength(1)
  })

  it.each([
    ['missing', { missing: [{ kind: 'model', name: 'x', where: 'vae' }], message: null }, 'Missing: x (vae)'],
    // The pod could not be read well enough to tell: a connection problem, not a change.
    ['cannot_connect', { missing: [], message: "Can't connect: not every workflow could be read.", digest: null },
      "Can't connect: not every workflow could be read."],
  ])('not ready (%s) updates the readiness line, once, with what the backend found', async (status, rest, text) => {
    const { error } = await refuse({
      kind: 'not_ready', error: text,
      readiness: { workflow_id: 'i2v', pod: 'pod-a', digest: 'i2v-1', status, loras: null, loras_truncated: false, ...rest },
    }, 409)
    expect(screen.getByTestId('remote-readiness')).toHaveTextContent(text)
    expect(screen.getAllByText(text)).toHaveLength(1)
    expect(error.message).not.toContain(text)
    expect(screen.queryByText(/changed/)).toBeNull()
    expect(getRunBlockers('rc')).not.toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Check readiness again' }))
    expect(await screen.findByText('Ready')).toBeInTheDocument()
  })

  it('readiness from another pod is not shown: the connection is read again', async () => {
    const before = () => api.count('GET /api/remote-comfyui/connection')
    const { error } = await refuse({
      kind: 'not_ready', error: 'No.',
      readiness: { workflow_id: 'i2v', pod: 'pod-b', digest: 'i2v-1', status: 'missing', missing: [], message: null, loras: null, loras_truncated: false },
    }, 409)
    expect(error.message).toMatch(/not started/)
    expect(screen.queryByText(/^Missing/)).toBeNull()
    await waitFor(() => expect(before()).toBe(2))
  })

  it('"changed" is shown once with Refresh, which reads everything again', async () => {
    const text = 'The pod or this workflow changed. Refresh the workflows and check the settings, then run again.'
    const { error } = await refuse({ kind: 'changed', error: text }, 409)
    expect(screen.getAllByText(text)).toHaveLength(1)
    expect(error.message).not.toContain('changed')
    expect(api.runs).toHaveLength(1)
    const before = api.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(screen.queryByText(text)).toBeNull())
    expect(await screen.findByText('Ready')).toBeInTheDocument()
    expect(api.calls.slice(before).sort()).toEqual([
      'GET /api/remote-comfyui/connection', 'GET /api/remote-comfyui/workflows', 'GET /api/remote-comfyui/workflows/i2v/readiness',
    ])
  })

  it('"changed" stays visible when the new pod is connected in between', async () => {
    const text = 'The pod or this workflow changed.'
    await refuse({ kind: 'changed', error: text }, 409)
    api.connection = SAME_LABEL
    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(api.count('GET /api/remote-comfyui/workflows')).toBe(2))
    expect(await screen.findAllByText(text)).toHaveLength(1)
  })

  it('a failed job shows its message once, and is not started again', async () => {
    const { props } = await renderReady()
    const run = start(props)
    await submitted()
    api.update({ status: 'FAILED', message: 'It broke.', error: { kind: 'provider_failure', message: 'It broke.' } })
    await run.settle()
    expect(((await run.end) as Error).message).toBe('It broke.')
    expect(screen.queryByText('It broke.')).toBeNull() // the block card shows what execute throws
    expect(api.count(RUN)).toBe(1)
  })
})

describe('cancel', () => {
  it('is an abort, and shows what the pod answered once it has', async () => {
    const { props } = await renderReady()
    const run = start(props)
    await submitted()
    await waitFor(() => expect(events.open()).toBe(1))
    act(() => run.controller.abort())
    await run.settle()
    expect(await run.end).toMatchObject({ name: 'AbortError' })
    expect(api.count('POST /api/jobs/job-1/cancel')).toBe(1)
    expect(screen.getByText(/Asking the pod to stop/)).toBeInTheDocument()
    const text = 'Cancelled, but the pod did not confirm that it stopped the job. It may still be running on the pod.'
    act(() => events.emit(api.update({ message: text })))
    expect(screen.getAllByText(text)).toHaveLength(1)
    expect(screen.queryByText(/Asking the pod to stop/)).toBeNull()
    expect(events.open()).toBe(0)
    expect(props.setOutput).not.toHaveBeenCalled()
  })

  it('before the reply has arrived, cancels the job as soon as it is known', async () => {
    const reply = held()
    api.onRun = async (body) => {
      await reply.promise
      return json({ ok: true, job: api.accept(body) })
    }
    const { props } = await renderReady()
    const run = start(props)
    await waitFor(() => expect(api.runs).toHaveLength(1))
    act(() => run.controller.abort())
    expect(api.calls.some((c) => c.endsWith('/cancel'))).toBe(false)
    reply.release()
    await run.settle()
    expect(await run.end).toMatchObject({ name: 'AbortError' })
    expect(api.count('POST /api/jobs/job-1/cancel')).toBe(1)
    act(() => { api.update({ message: 'Cancelled. Nothing was sent.' }) })
    expect(await screen.findByText('Cancelled. Nothing was sent.', {}, { timeout: 4000 })).toBeInTheDocument()
    expect(props.setOutput).not.toHaveBeenCalled()
  })

  it('asks again when the first cancel did not reach BlockFlow', async () => {
    let lost = true
    api.onCancel = (job) => {
      if (!lost) return { ...job, status: 'CANCELLED', message: 'Cancelled. The job was stopped on the pod.', updated_at: 50 }
      lost = false
      return job
    }
    const { props } = await renderReady()
    const run = start(props)
    await submitted()
    act(() => run.controller.abort())
    await run.settle()
    expect(await screen.findByText('Cancelled. The job was stopped on the pod.', {}, { timeout: 8000 })).toBeInTheDocument()
    expect(api.count('POST /api/jobs/job-1/cancel')).toBe(2)
  })

  it('a late end of a cancelled run does not touch the next run', async () => {
    const reply = held()
    api.onRun = async (body) => {
      if (api.runs.length === 1) await reply.promise
      return json({ ok: true, job: api.accept(body, { job_id: `job-${body === api.runs[0] ? 'old' : 'new'}` }) })
    }
    const { props } = await renderReady()
    const old = start(props)
    await waitFor(() => expect(api.runs).toHaveLength(1))
    act(() => old.controller.abort())
    const next = start(props)
    await submitted()
    act(() => events.emit(api.update({ message: 'Sampling 1/8', progress: 0.125 }, 'job-new')))
    reply.release()
    await old.settle()
    expect(screen.getByText('Sampling 1/8')).toBeInTheDocument()
    expect(screen.queryByText(/Asking the pod to stop/)).toBeNull()
    expect(api.jobs.find((j) => j.job_id === 'job-old')?.status).toBe('CANCELLED')
    api.update(DONE, 'job-new')
    await next.settle()
    expect(await next.end).toBe('done')
  })
})

describe('a reload', () => {
  const body = { workflow_id: 'i2v', inputs: { prompt: 'A fox' }, settings: { seed: 9 }, client_request_id: 'req-1' }

  it('rejoins its job without submitting, and gives the video', async () => {
    api.jobs = [remoteJob(body, { message: 'Sampling 3/8', progress: 0.375 })]
    pendingJob()
    const { props } = await renderReady()
    expect(props.setExecutionStatus).toHaveBeenCalledWith('running')
    expect(await screen.findByText('Sampling 3/8')).toBeInTheDocument()
    expect(getRunBlockers('rc')).toEqual([expect.stringMatching(/still following/)])
    api.update(DONE)
    await waitFor(() => expect(props.setExecutionStatus).toHaveBeenLastCalledWith('completed'), { timeout: 4000 })
    expect(props.setOutput).toHaveBeenCalledWith('video', expect.objectContaining({ local: VIDEO }))
    expect(api.runs).toEqual([])
    await waitFor(() => expect(getRunBlockers('rc')).toEqual([]))
  })

  it.each([
    ['another pod', SAME_LABEL],
    ['no pod', NONE],
  ])('rejoins its job when the connection is now %s, and keeps it when the connection changes again', async (_name, connection) => {
    api.connection = connection
    api.jobs = [remoteJob(body, { message: 'Sampling 3/8', progress: 0.375 })]
    pendingJob()
    const props = blockProps('rc')
    renderRemote(Component(), props)
    expect(await screen.findByText('Sampling 3/8')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel run' })).toBeInTheDocument()
    api.connection = { ...SAME_LABEL, key: 'pod-c' }
    act(() => { window.dispatchEvent(new Event('focus')) })
    await screen.findByLabelText('Workflow')
    expect(screen.getByText('Sampling 3/8')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel run' })).toBeInTheDocument()
    expect(api.calls.some((c) => c.endsWith('/cancel'))).toBe(false)
    api.update(DONE)
    await waitFor(() => expect(props.setExecutionStatus).toHaveBeenLastCalledWith('completed'), { timeout: 4000 })
  })

  it('a running job also survives a connection change without a reload', async () => {
    const { props } = await renderReady()
    const run = start(props)
    await submitted()
    act(() => events.emit(api.update({ message: 'Sampling 3/8', progress: 0.375 })))
    api.connection = SAME_LABEL
    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(api.count('GET /api/remote-comfyui/workflows')).toBe(2))
    expect(screen.getByText('Sampling 3/8')).toBeInTheDocument()
    act(() => { api.update(DONE) })
    await run.settle()
    expect(await run.end).toBe('done')
    expect(api.calls.some((c) => c.endsWith('/cancel'))).toBe(false)
  })

  it('shows why a job on another pod ended, and does not start it again', async () => {
    const message = 'BlockFlow restarted, and the saved pod is not the one this job was sent to.'
    api.jobs = [remoteJob(body, { status: 'FAILED', message, error: { kind: 'interrupted', message } })]
    pendingJob()
    const { props } = await renderReady()
    await waitFor(() => expect(props.setExecutionStatus).toHaveBeenLastCalledWith('error', message))
    expect(screen.queryByText(message)).toBeNull() // shown by the block card
    expect(api.runs).toEqual([])
  })

  it('its job can be cancelled, and says what the pod answered', async () => {
    api.jobs = [remoteJob(body, { message: 'Sampling 3/8' })]
    pendingJob()
    const { props } = await renderReady()
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel run' }))
    await waitFor(() => expect(props.setExecutionStatus).toHaveBeenLastCalledWith('cancelled'))
    expect(api.count('POST /api/jobs/job-1/cancel')).toBe(1)
    act(() => events.emit(api.update({ message: 'Cancelled. The job was stopped on the pod.' })))
    expect(await screen.findByText('Cancelled. The job was stopped on the pod.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel run' })).toBeNull()
  })

  describe('before the submit was answered', () => {
    beforeEach(() => {
      save('remote_submit', { clientRequestId: 'req-1', cancelled: false })
    })

    it('finds the job by its request id, follows it and never submits', async () => {
      api.jobs = [jobSnapshot({ job_id: 'x' }), remoteJob(body, { message: 'Sampling 3/8' })]
      const { props } = await renderReady()
      expect(await screen.findByText('Sampling 3/8')).toBeInTheDocument()
      expect(localStorage.getItem('block_rc_remote_submit')).toBeNull()
      expect(localStorage.getItem('block_rc_pending_jobs_v1')).toContain('job-1') // for the next reload
      api.update(DONE)
      await waitFor(() => expect(props.setExecutionStatus).toHaveBeenLastCalledWith('completed'), { timeout: 4000 })
      expect(api.runs).toEqual([])
    })

    it('stops a new run while it is looking, and says when nothing can be found', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const { props } = await renderReady()
      expect(getRunBlockers('rc')).toEqual([expect.stringMatching(/still looking for the run/)])
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
      expect(props.setExecutionStatus).toHaveBeenLastCalledWith('error', expect.stringMatching(/may be running on the pod/))
      expect(getRunBlockers('rc')).toEqual([])
      expect(api.runs).toEqual([])
      expect(localStorage.getItem('block_rc_remote_submit')).toBeNull()
    })

    it('a cancel from before the reload, or while looking, reaches the job', async () => {
      save('remote_submit', { clientRequestId: 'req-1', cancelled: true })
      api.jobs = [remoteJob(body)]
      const { props } = await renderReady()
      await waitFor(() => expect(api.count('POST /api/jobs/job-1/cancel')).toBe(1))
      expect(props.setExecutionStatus).toHaveBeenLastCalledWith('cancelled')
      cleanup()

      save('remote_submit', { clientRequestId: 'req-2', cancelled: false })
      api.jobs = []
      const again = await renderReady()
      fireEvent.click(screen.getByRole('button', { name: 'Cancel run' }))
      api.jobs = [remoteJob({ ...body, client_request_id: 'req-2' }, { job_id: 'job-2' })]
      await waitFor(() => expect(api.count('POST /api/jobs/job-2/cancel')).toBe(1), { timeout: 5000 })
      expect(again.props.setExecutionStatus).toHaveBeenLastCalledWith('cancelled')
      expect(api.runs).toEqual([])
    })
  })
})

// ---- whole pipelines ----

type PipelineApi = ReturnType<typeof usePipeline>
let pipeline: PipelineApi

function Canvas() {
  const value = usePipeline()
  useEffect(() => { pipeline = value })
  return <>{[...walkBlocks(value.pipeline.blocks)].map((b, i) => <BlockCard key={b.id} block={b} displayNumber={String(i + 1)} />)}</>
}

let tab = 0
function renderPipeline(blocks: unknown[]) {
  const flowJson = JSON.stringify({ name: 'f', version: 1, schema_version: 6, created_at: '', blocks })
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <PipelineTabsProvider>
        <PipelineProvider tabId={`remote-${++tab}`} flowJson={flowJson}>
          <BlockLayoutProvider><Canvas /></BlockLayoutProvider>
        </PipelineProvider>
      </PipelineTabsProvider>
    </SWRConfig>,
  )
}

const REMOTE = (config: Record<string, unknown> = {}) => ({
  type: 'remoteComfyui',
  config: { workflow_id: 'i2v', prompt: 'A fox', use_upstream_prompt: false, settings: {}, ...config },
})
const LOADER = {
  type: 'uploadImageToTmpfiles',
  config: { items: [{ id: 'i', label: 'photo.png', status: 'ready', local: '/outputs/photo.png' }] },
}
const block = (type: string) => [...walkBlocks(pipeline.pipeline.blocks)].find((b) => b.type === type)!
const stateOf = (type: string) => pipeline.blockStates.get(block(type).id)
const savedRun = () => vi.mocked(saveRun).mock.calls[0][0] as RunEntry

async function runPipeline() {
  let result!: { hadError: boolean }
  await act(async () => { result = await pipeline.runPipeline() })
  return result
}

/** Answer the other blocks' requests too; a Remote ComfyUI run finishes by itself. */
function wholeBackend() {
  let generated = 0
  const real = api.handle
  api.onRun = (request) => json({ ok: true, job: api.accept(request, DONE) })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const remote = await real(input, init)
    if (remote && remote.status !== 404) return remote
    if (url === '/api/providers/catalog') return json(CATALOG_BOTH)
    if (url === '/api/generation/validate') return json({ ok: true, issues: [] })
    if (url === '/api/generation/estimate') return json({ ok: true, estimate: null })
    if (url === '/api/generation/check-references') return json({ ok: true, results: [{ index: 0, status: 'ok', detail: '' }] })
    const image = jobSnapshot({
      job_id: 'image-1', status: 'COMPLETED', outputs: [{ kind: 'image', url: '/outputs/seedream.png', local_url: '/outputs/seedream.png' }],
    })
    if (url === '/api/generation/submit') {
      generated += 1
      return json({ ok: true, job: image })
    }
    if (url === '/api/jobs/image-1') return json({ ok: true, job: image })
    if (url.startsWith('/api/blocks/prompt_writer/providers')) {
      return json({ providers: [{
        id: 'openrouter', label: 'OpenRouter', kind: 'hosted', available: true, reason: null,
        models: [{ id: 'm', name: 'M', accepts: [] }], models_error: null, base_url: null,
      }] })
    }
    if (url === '/api/blocks/prompt_writer/generate') return json({ ok: true, text: 'A written prompt' })
    return json({ ok: true, prompts: [] })
  }))
  return { generated: () => generated }
}

describe('whole pipelines', () => {
  it('Text to Image, Remote ComfyUI, Video Viewer: the image goes in, and the run keeps its own prompt and seed', async () => {
    wholeBackend()
    renderPipeline([
      { type: 'textToImage', config: { prompt: 'A still of a fox' } }, REMOTE(), { type: 'videoViewer' },
    ])
    await screen.findByText('Ready')
    await waitFor(() => expect(getRunBlockers(block('remoteComfyui').id)).toEqual([]))
    expect(await runPipeline()).toEqual({ hadError: false })
    expect(api.runs[0].inputs).toEqual({ prompt: 'A fox', image: '/outputs/seedream.png' })
    expect(stateOf('remoteComfyui')?.status).toBe('completed')
    expect(stateOf('videoViewer')).toMatchObject({ status: 'completed', outputs: { video: { local: VIDEO } } })
    // The image and the video made from it are an artifact each.
    const [image, run] = vi.mocked(saveRun).mock.calls.map((c) => c[0] as RunEntry)
    expect(saveRun).toHaveBeenCalledTimes(2)
    expect(runOutputs(image)).toEqual([{ kind: 'image', url: '/outputs/seedream.png' }])
    expect(runPrompt(image)).toBe('A still of a fox')
    expect(runOutputs(run)).toEqual([{ kind: 'video', url: VIDEO }])
    expect(runPrompt(run)).toBe('A fox')
    expect(runSettings(run)).toContainEqual({ label: 'Seed', value: '4242' })
    // A restored flow with a random seed stays random.
    expect(JSON.stringify(run.flow_snapshot)).not.toContain('4242')
  })

  it('Image Loader and Prompt Writer feed it, and Artifacts shows the written prompt', async () => {
    wholeBackend()
    renderPipeline([
      LOADER, { type: 'promptWriter', config: { user_prompt: 'idea', local_settings: { provider: 'openrouter', model: 'm' } } },
      REMOTE({ use_upstream_prompt: true }), { type: 'videoViewer' },
    ])
    await screen.findByText('Ready')
    await waitFor(() => expect(getRunBlockers(block('remoteComfyui').id)).toEqual([]))
    expect(await runPipeline()).toEqual({ hadError: false })
    expect(api.runs[0].inputs).toEqual({ prompt: 'A written prompt', image: '/outputs/photo.png' })
    expect(runPrompt(savedRun())).toBe('A written prompt')
  })

  it('a block that is not ready stops the pipeline before the paid image is made', async () => {
    const whole = wholeBackend()
    api.readiness = { status: 'missing', missing: [{ kind: 'model', name: 'x', where: 'vae' }], message: null }
    renderPipeline([{ type: 'textToImage', config: { prompt: 'A still' } }, REMOTE(), { type: 'videoViewer' }])
    await screen.findByText('Missing: x (vae)')
    expect(await runPipeline()).toEqual({ hadError: true })
    expect(whole.generated()).toBe(0)
    expect(api.runs).toEqual([])
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('"Remote ComfyUI" is missing something on the pod'))
  })

  it('a check the pod refuses starts no block and keeps the last results; then it runs', async () => {
    const whole = wholeBackend()
    renderPipeline([{ type: 'textToImage', config: { prompt: 'A still' } }, REMOTE(), { type: 'videoViewer' }])
    await screen.findByText('Ready')
    await waitFor(() => expect(getRunBlockers(block('remoteComfyui').id)).toEqual([]))
    expect(await runPipeline()).toEqual({ hadError: false })
    expect(whole.generated()).toBe(1)
    const before = stateOf('textToImage')

    api.onValidate = () => json({
      ok: false, kind: 'validation', error: 'Too long.', issues: [{ field: 'settings.duration', message: 'Too long.' }],
    }, 422)
    expect(await runPipeline()).toEqual({ hadError: true })
    expect(toast.error).toHaveBeenLastCalledWith(
      'Pipeline not started: "Remote ComfyUI" has a setting to fix: Too long. Fix it, then run again.',
    )
    expect(whole.generated()).toBe(1)
    expect(api.runs).toHaveLength(1)
    expect(stateOf('textToImage')).toEqual(before)
    expect(stateOf('videoViewer')).toMatchObject({ status: 'completed', outputs: { video: { local: VIDEO } } })

    api.onValidate = undefined
    expect(await runPipeline()).toEqual({ hadError: false })
    expect(whole.generated()).toBe(2)
    expect(api.runs).toHaveLength(2)
    expect(api.checks[2]).toMatchObject({ pending_inputs: ['image'], inputs: { prompt: 'A fox' } })
  })

  it('a failed run shows its message once, on the block card', async () => {
    wholeBackend()
    api.onRun = (request) => json({
      ok: true, job: api.accept(request, { status: 'FAILED', message: 'It broke.', error: { kind: 'x', message: 'It broke.' } }),
    })
    renderPipeline([LOADER, REMOTE(), { type: 'videoViewer' }])
    await screen.findByText('Ready')
    await waitFor(() => expect(getRunBlockers(block('remoteComfyui').id)).toEqual([]))
    expect(await runPipeline()).toEqual({ hadError: true })
    expect(screen.getAllByText(/It broke\./)).toHaveLength(1)
  })

  it('a cancelled run is cancelled, not failed, and its header has no percentage', async () => {
    wholeBackend()
    api.onRun = (request) => json({ ok: true, job: api.accept(request, { message: 'Sampling 4/8', progress: 0.5 }) })
    renderPipeline([LOADER, REMOTE(), { type: 'videoViewer' }])
    await screen.findByText('Ready')
    await waitFor(() => expect(getRunBlockers(block('remoteComfyui').id)).toEqual([]))
    let done!: Promise<unknown>
    act(() => { done = pipeline.runPipeline() })
    expect(await screen.findByText('Sampling 4/8')).toBeInTheDocument()
    for (const badge of screen.getAllByTestId('block-status-badge')) expect(badge.textContent).not.toContain('%')
    // The pipeline's own Cancel covers it, so the block shows none.
    expect(screen.queryByRole('button', { name: 'Cancel run' })).toBeNull()
    await act(async () => {
      pipeline.cancelPipeline()
      await done
    })
    expect(stateOf('remoteComfyui')?.status).toBe('cancelled')
    await waitFor(() => expect(api.count('POST /api/jobs/job-1/cancel')).toBe(1))
  })

  it('two blocks run on their own', async () => {
    wholeBackend()
    renderPipeline([LOADER, REMOTE({ prompt: 'One' }), REMOTE({ prompt: 'Two' })])
    await waitFor(() => expect(screen.getAllByText('Ready')).toHaveLength(2))
    const ids = [...walkBlocks(pipeline.pipeline.blocks)].slice(1).map((b) => b.id)
    await waitFor(() => expect(ids.flatMap(getRunBlockers)).toEqual([]))
    expect(await runPipeline()).toEqual({ hadError: false })
    expect(api.runs.map((r) => r.inputs.prompt)).toEqual(['One', 'Two'])
    expect(new Set(api.runs.map((r) => r.client_request_id)).size).toBe(2)
    expect(I2V.digest).toBe(api.runs[0].digest)
  })
})
