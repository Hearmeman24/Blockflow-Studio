import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadPendingJobRun } from '@/lib/pipeline/job-pending'
import type { JobSnapshot } from '@/lib/types'
import { jobSnapshot } from '@/test-utils/byok-harness'
import { RemoteComfyuiError } from './api'
import {
  LOST_RUN,
  RUN_LINKS,
  RUN_LINK_EVENTS,
  buildRunCheck,
  buildRunRequest,
  cancelOutcome,
  findRun,
  loadPendingSubmit,
  newerJob,
  nextLink,
  outputKindOf,
  recordOfJob,
  runBlockers,
  splitIssues,
  startRemoteRun,
  type BlockerState,
  type RunLink,
  type RunLinkEvent,
} from './run'
import type { RemoteWorkflow } from './types'

const I2V: RemoteWorkflow = {
  id: 'i2v', version: 2, title: 'Image to Video', output_kind: 'video', digest: 'd1', min_files: 0, loras: null,
  inputs: [{ name: 'words', kind: 'text', min: 1, max: 1 }, { name: 'first', kind: 'image', min: 1, max: 1 }],
  controls: [
    { name: 'duration', type: 'integer', label: 'Duration', unit: 's', min: 1, max: 15, default: 5 },
    { name: 'seed', type: 'seed', label: 'Seed', min: 0, max: 10 },
  ],
}
const IMAGE = { kind: 'image-ref', local: '/outputs/a.png' }

const remoteJob = (over: Partial<JobSnapshot> = {}) => jobSnapshot({
  provider: 'remote_comfyui', model: 'i2v', mode: 'workflow',
  request: {
    workflow_id: 'i2v', workflow_version: 2, workflow_title: 'Image to Video', client_request_id: 'x',
    inputs: { first: '/outputs/a.png', words: 'A fox' }, settings: { duration: 5, seed: 7 },
    output: { node: '119', kind: 'video' }, client_id: 'secret', pod_fingerprint: 'f', stages: { 1: 'x' },
  },
  ...over,
})

const build = (over: Partial<Parameters<typeof buildRunRequest>[0]> = {}) => buildRunRequest({
  workflow: I2V, pod: 'pod-a', drafts: {}, loras: [], prompt: 'x', inputs: { image: IMAGE }, ...over,
})

describe('buildRunCheck', () => {
  const check = (over: Partial<Parameters<typeof buildRunCheck>[0]> = {}) => buildRunCheck({
    workflow: I2V, pod: 'pod-a', drafts: {}, loras: [], prompt: ' A fox ', hasSource: (kind) => kind === 'image', ...over,
  })

  it('sends a typed prompt, and names what comes from an earlier block without a value for it', () => {
    expect(check()).toEqual({
      workflow_id: 'i2v', pod: 'pod-a', digest: 'd1', loras: [],
      inputs: { words: 'A fox' }, settings: { duration: 5, seed: null }, pending_inputs: ['first'],
    })
    expect(check({ prompt: null })).toMatchObject({ inputs: {}, pending_inputs: ['words', 'first'] })
    expect(check({ hasSource: () => false, prompt: ' ' })).toMatchObject({ inputs: {}, pending_inputs: [] })
  })

  it('sends LoRAs in the order shown, and refuses what can not be sent', () => {
    const limits = { max: 8, min: -2, max_strength: 2, step: 0.05, default: 1 }
    const rows = [{ id: '2', name: 'b', strength: '0.50' }, { id: '1', name: 'a', strength: 1 }]
    expect(check({ workflow: { ...I2V, loras: limits }, loras: rows }).loras).toEqual([
      { name: 'b', strength: 0.5 }, { name: 'a', strength: 1 },
    ])
    expect(() => check({ workflow: { ...I2V, loras: limits }, loras: [{ id: '1', name: 'a', strength: '-' }] })).toThrow(/Strength/)
    expect(check({ loras: rows }).loras).toEqual([]) // this workflow takes none
    expect(() => check({ drafts: { duration: 16 } })).toThrow(/Duration/)
    // A run never names pending inputs: the backend refuses the key.
    expect('pending_inputs' in build()).toBe(false)
  })
})

describe('buildRunRequest', () => {
  it('sends each input under its own name, the settings, null for a random seed, and what the user was looking at', () => {
    expect(build({ prompt: ' A fox ' })).toEqual({
      workflow_id: 'i2v', pod: 'pod-a', digest: 'd1',
      inputs: { words: 'A fox', first: '/outputs/a.png' }, settings: { duration: 5, seed: null }, loras: [],
    })
    expect(build({ drafts: { seed: 3, duration: 15 }, inputs: { image: ['/outputs/b.png'] } })).toMatchObject({
      inputs: { first: '/outputs/b.png' }, settings: { duration: 15, seed: 3 },
    })
  })

  it('leaves out an optional input that has no value, and kinds the workflow does not take', () => {
    const optional = { ...I2V, inputs: I2V.inputs.map((i) => ({ ...i, min: 0 })) }
    expect(build({ workflow: optional, prompt: ' ', inputs: { video: { kind: 'video-ref', local: '/outputs/v.mp4' } } }).inputs).toEqual({})
  })

  it.each([
    ['no prompt', '', { image: IMAGE }, {}, 'needs a prompt'],
    ['no image', 'x', {}, {}, 'needs an image'],
    ['two images', 'x', { image: [IMAGE, { ...IMAGE, local: '/outputs/b.png' }] }, {}, 'takes 1 image, and 2 arrived'],
    ['only a link', 'x', { image: { kind: 'image-ref', local: '', url: 'https://cdn.test/a.png' } }, {}, 'not saved on this computer'],
    ['an invalid control', 'x', { image: IMAGE }, { duration: 16 }, 'Duration must be a whole number from 1 to 15.'],
  ])('refuses %s', (_name, prompt, inputs, drafts, message) => {
    expect(() => build({ drafts, prompt, inputs })).toThrow(message)
  })
})

describe('runBlockers', () => {
  const READY: BlockerState = {
    list: { kind: 'ready', data: { pod: 'pod-a', workflows: [I2V], skipped: [], incomplete: false } },
    refresh: { kind: 'idle' },
    workflowId: 'i2v',
    readiness: {
      kind: 'ready',
      data: { workflow_id: 'i2v', pod: 'pod-a', digest: 'd1', status: 'ready', missing: [], message: null, loras: null, loras_truncated: false },
    },
    drafts: {},
    loraProblems: [],
    hasPrompt: true,
    hasSource: () => true,
    loaded: () => 0,
    link: 'none',
  }

  it('refuses more files than the workflow takes when a loader gives them', () => {
    const loaded = (count: number) => runBlockers({ ...READY, loaded: (kind) => (kind === 'image' ? count : 0) })
    expect(loaded(1)).toEqual([])
    expect(loaded(3)).toEqual(['takes 1 image, and 3 are coming in'])
  })

  const withStatus = (status: 'missing' | 'cannot_connect' | 'unavailable' | 'checking') => ({
    readiness: {
      kind: 'ready' as const,
      data: { workflow_id: 'i2v', pod: 'pod-a', digest: 'd1', status, missing: [], message: null, loras: null, loras_truncated: false },
    },
  })

  it('lets a ready block run, also when its sources have no output yet', () => {
    expect(runBlockers(READY)).toEqual([])
  })

  it.each<[string, Partial<BlockerState>, RegExp]>([
    ['loading the list', { list: { kind: 'loading' } }, /still reading the workflows/],
    ['a failed list', { list: { kind: 'error', message: 'x' } }, /can't read the workflows/],
    ['an incomplete list', {
      list: { kind: 'ready', data: { pod: 'pod-a', workflows: [I2V], skipped: [], incomplete: true } },
    }, /can't read every workflow/],
    ['a refresh in progress', { refresh: { kind: 'pending' } }, /still reading the workflows/],
    ['a failed refresh', { refresh: { kind: 'error', message: 'x' } }, /can't read the workflows/],
    ['no workflow', { workflowId: null }, /needs a workflow/],
    ['a workflow that is gone', { workflowId: 'gone' }, /not on the connected pod/],
    ['a check in progress', { readiness: { kind: 'loading' } }, /still checking/],
    ['a failed check', { readiness: { kind: 'error', message: 'x' } }, /could not check/],
    ['checking', withStatus('checking'), /still checking/],
    ['missing files', withStatus('missing'), /missing something/],
    ['no contact', withStatus('cannot_connect'), /can't connect/],
    ['unavailable', withStatus('unavailable'), /not on the connected pod/],
    ['an invalid control', { drafts: { duration: 16 } }, /Duration must be a whole number/],
    ['an invalid LoRA', { loraProblems: ['Strength must be a number.'] }, /has a LoRA to fix: Strength must be a number/],
    ['no prompt', { hasPrompt: false }, /needs a prompt/],
    ['no image source', { hasSource: (kind) => kind !== 'image' }, /needs an image from a block before it/],
    ['a run found after a reload', { link: 'recovering' }, /still looking for the run/],
    ['a reattached run', { link: 'reattached' }, /still following/],
  ])('stops the pipeline for %s', (_name, change, message) => {
    const found = runBlockers({ ...READY, ...change })
    expect(found).toHaveLength(1)
    expect(found[0]).toMatch(message)
  })

  it('its own run does not block the next one', () => {
    expect(runBlockers({ ...READY, link: 'runner' })).toEqual([])
  })
})

describe('run link', () => {
  const NEXT: Record<RunLink, Record<RunLinkEvent, RunLink>> = {
    none: { start: 'runner', recover: 'recovering', reattach: 'reattached', end: 'none' },
    runner: { start: 'runner', recover: 'runner', reattach: 'runner', end: 'none' },
    recovering: { start: 'runner', recover: 'recovering', reattach: 'reattached', end: 'none' },
    reattached: { start: 'runner', recover: 'reattached', reattach: 'reattached', end: 'none' },
  }
  it.each(RUN_LINKS.flatMap((link) => RUN_LINK_EVENTS.map((event) => [link, event] as const)))('%s + %s', (link, event) => {
    expect(nextLink(link, event)).toBe(NEXT[link][event])
  })
})

describe('newerJob', () => {
  it('never goes back: not to an older update, and not from a job that ended', () => {
    const at = (updated_at: number, over: Partial<JobSnapshot> = {}) => remoteJob({ status: 'RUNNING', updated_at, ...over })
    const now = at(5)
    expect(newerJob(null, now)).toBe(now)
    expect(newerJob(now, at(4))).toBe(now)
    expect(newerJob(now, at(6)).updated_at).toBe(6)
    const ended = at(7, { status: 'COMPLETED' })
    expect(newerJob(ended, at(8))).toBe(ended)
    expect(newerJob(at(3, { status: 'CANCELLED' }), at(4, { status: 'CANCELLED', message: 'new' })).message).toBe('new')
  })
})

describe('cancelOutcome', () => {
  it('waits until the pod has answered, and asks again while the job is active', () => {
    expect(cancelOutcome(remoteJob({ status: 'CANCELLED', message: 'Cancelled' }))).toEqual({ kind: 'waiting' })
    expect(cancelOutcome(remoteJob({ status: 'CANCELLED', message: 'Cancelled. It was stopped.' })))
      .toEqual({ kind: 'done', text: 'Cancelled. It was stopped.' })
    for (const status of ['QUEUED', 'RUNNING'] as const) expect(cancelOutcome(remoteJob({ status }))).toEqual({ kind: 'ask_again' })
    expect(cancelOutcome(remoteJob({ status: 'COMPLETED' }))).toMatchObject({ kind: 'done', text: expect.stringMatching(/already finished/) })
    for (const status of ['FAILED', 'TIMED_OUT'] as const) {
      expect(cancelOutcome(remoteJob({ status, message: 'Why' }))).toEqual({ kind: 'done', text: 'Why' })
    }
  })
})

describe('what a finished job gives', () => {
  it('reads the output kind from the job, so a reload needs no workflow list', () => {
    expect(outputKindOf(remoteJob())).toBe('video')
    expect(outputKindOf(remoteJob({ request: {}, outputs: [{ kind: 'image', url: '/outputs/a.png' }] }))).toBe('image')
    expect(outputKindOf(remoteJob({ request: {} }))).toBe('video')
  })

  it('records the prompt, the workflow and the seed that was used, and nothing about the pod', () => {
    expect(recordOfJob(remoteJob({ job_id: 'j1' }))).toEqual({
      job_id: 'j1', workflow_id: 'i2v', workflow_title: 'Image to Video', workflow_version: 2,
      prompt: 'A fox', settings: { duration: 5, seed: 7 }, loras: [],
    })
    expect(recordOfJob(remoteJob({ job_id: 'j1', request: { inputs: [], settings: 'x' } }))).toEqual({
      job_id: 'j1', workflow_id: 'i2v', workflow_title: 'i2v', workflow_version: null, prompt: '', settings: {}, loras: [],
    })
  })
})

describe('splitIssues', () => {
  it('puts an issue at its field when the workflow has it, and keeps the rest', () => {
    const issue = (field: string) => ({ field, message: `About ${field}` })
    const issues = ['settings.duration', 'inputs.first', 'settings.gone', '', 'inputs.seed', 'pending_inputs'].map(issue)
    expect(splitIssues(I2V, issues, [])).toEqual({
      fields: { 'settings.duration': 'About settings.duration', 'inputs.first': 'About inputs.first' },
      rest: ['About settings.gone', 'About ', 'About inputs.seed', 'About pending_inputs'],
    })
  })

  it('names a LoRA issue by the row that was sent, not by its place', () => {
    const limits = { max: 8, min: -2, max_strength: 2, step: 0.05, default: 1 }
    const issue = (field: string) => ({ field, message: field })
    const rows = [{ id: 'r9', name: 'a', strength: 1 }, { id: 'r4', name: 'b', strength: 1 }]
    const fields = ['loras', 'loras.0.name', 'loras.1.strength', 'loras.2.name', 'loras.01.name', 'loras.1.other', 'loras.-1.name']
    expect(splitIssues({ ...I2V, loras: limits }, fields.map(issue), rows)).toEqual({
      fields: { loras: 'loras', 'loras.r9.name': 'loras.0.name', 'loras.r4.strength': 'loras.1.strength' },
      rest: ['loras.2.name', 'loras.01.name', 'loras.1.other', 'loras.-1.name'],
    })
    expect(splitIssues(I2V, [issue('loras')], []).rest).toEqual(['loras'])
  })
})

// ---- submitting ----

const REQUEST = { workflow_id: 'i2v', pod: 'pod-a', digest: 'd1', inputs: {}, settings: {}, loras: [] }

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status })
}

describe('startRemoteRun', () => {
  let calls: string[]
  let posted: Array<{ client_request_id: string }>
  let onSubmit: (body: { client_request_id: string }) => Promise<Response>
  let listed: () => JobSnapshot[]
  let polled: () => JobSnapshot

  beforeEach(() => {
    sessionStorage.clear()
    calls = []
    posted = []
    onSubmit = async () => json({ ok: true, job: remoteJob({ job_id: 'j1' }) })
    listed = () => []
    polled = () => remoteJob({ job_id: 'j1', status: 'COMPLETED' })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method ?? 'GET'} ${url.split('?')[0]}`)
      if (url === '/api/remote-comfyui/runs') {
        const body = JSON.parse(String(init?.body)) as { client_request_id: string }
        posted.push(body)
        return onSubmit(body)
      }
      if (url.endsWith('/cancel')) return json({ ok: true, job: remoteJob({ status: 'CANCELLED' }) })
      if (url.startsWith('/api/jobs?')) return json({ ok: true, jobs: listed() })
      return json({ ok: true, job: polled() })
    }))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const start = (signal = new AbortController().signal, blockId = 'b') => startRemoteRun({
    blockId, request: REQUEST, signal, pollIntervalMs: 1, lookupIntervalMs: 1,
  })
  const asListed = (body: { client_request_id: string }) => {
    listed = () => [
      remoteJob({ job_id: 'other', request: { client_request_id: 'other' } }),
      remoteJob({ job_id: 'j1', request: { client_request_id: body.client_request_id } }),
    ]
  }

  it('submits once, remembers the request until the job is remembered, and follows the job', async () => {
    const during: unknown[] = []
    onSubmit = async (body) => {
      during.push(loadPendingSubmit('b'), body.client_request_id)
      return json({ ok: true, job: remoteJob({ job_id: 'j1' }) })
    }
    let polls = 0
    polled = () => {
      polls += 1
      // Stored before the first poll; the submit's record goes only after that.
      during.push(loadPendingJobRun('b')?.submitted[0].jobId)
      if (polls === 2) during.push(loadPendingSubmit('b'))
      return remoteJob({ job_id: 'j1', status: polls === 2 ? 'COMPLETED' : 'RUNNING' })
    }
    expect((await start()).status).toBe('COMPLETED')
    expect(during).toEqual([{ clientRequestId: during[1], cancelled: false }, during[1], 'j1', 'j1', null])
    expect(posted).toHaveLength(1)
    expect(loadPendingJobRun('b')).toBeNull()
  })

  it('every run has its own request id', async () => {
    await start()
    await start()
    expect(new Set(posted.map((p) => p.client_request_id)).size).toBe(2)
  })

  it.each<[string, () => Promise<Response>]>([
    ['a dropped connection', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a proxy error page', async () => new Response('<html>', { status: 500 })],
    ['an unreadable answer', async () => new Response('', { status: 200 })],
    ['an answer without a job', async () => json({ ok: true })],
  ])('finds the job by its request id after %s, and never sends it again', async (_name, reply) => {
    onSubmit = async (body) => {
      asListed(body)
      return reply()
    }
    expect((await start()).job_id).toBe('j1')
    expect(posted).toHaveLength(1)
  })

  it('also finds a job that already ended', async () => {
    onSubmit = async (body) => {
      listed = () => [remoteJob({ job_id: 'j1', status: 'COMPLETED', request: { client_request_id: body.client_request_id } })]
      throw new TypeError('Failed to fetch')
    }
    expect((await start()).status).toBe('COMPLETED')
    expect(posted).toHaveLength(1)
  })

  it('says the run may have started when it cannot be found, and does not send it again', async () => {
    onSubmit = async () => { throw new TypeError('Failed to fetch') }
    await expect(start()).rejects.toThrow(LOST_RUN)
    expect(posted).toHaveLength(1)
    expect(calls.filter((c) => c === 'GET /api/jobs').length).toBeGreaterThan(5)
    expect(loadPendingSubmit('b')).toBeNull()
  })

  it('a refusal is final: no lookup, and its details are kept', async () => {
    onSubmit = async () => json({
      ok: false, kind: 'validation', error: 'Bad.', issues: [{ field: 'settings.duration', message: 'Too long.', code: 'x' }],
    }, 422)
    const err = await start().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RemoteComfyuiError)
    expect(err).toMatchObject({ kind: 'validation', issues: [{ field: 'settings.duration', message: 'Too long.' }] })
    expect(calls).toEqual(['POST /api/remote-comfyui/runs'])
    expect(loadPendingSubmit('b')).toBeNull()

    const readiness = { workflow_id: 'i2v', pod: 'pod-a', digest: 'd1', status: 'missing', missing: [], message: null, loras: null, loras_truncated: false }
    onSubmit = async () => json({ ok: false, kind: 'not_ready', error: 'No.', issues: [], readiness }, 409)
    await expect(start()).rejects.toMatchObject({ kind: 'not_ready', readiness })
  })

  it('a run cancelled before it starts sends nothing', async () => {
    await expect(start(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls).toEqual([])
  })

  it.each([false, true])('a cancel before the reply is remembered and cancels the job as soon as it is known (reply lost: %s)', async (lost) => {
    const controller = new AbortController()
    onSubmit = async (body) => {
      controller.abort()
      expect(loadPendingSubmit('b')).toEqual({ clientRequestId: body.client_request_id, cancelled: true })
      asListed(body)
      if (lost) throw new TypeError('Failed to fetch')
      return json({ ok: true, job: remoteJob({ job_id: 'j1' }) })
    }
    await expect(start(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls.filter((c) => c.endsWith('/cancel'))).toEqual(['POST /api/jobs/j1/cancel'])
    expect(posted).toHaveLength(1)
    expect(loadPendingSubmit('b')).toBeNull()
    expect(loadPendingJobRun('b')).toBeNull()
  })

  it('a cancelled submit that is refused stays a cancel', async () => {
    const controller = new AbortController()
    onSubmit = async () => {
      controller.abort()
      return json({ ok: false, kind: 'not_ready', error: 'No.', issues: [] }, 409)
    }
    await expect(start(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('a newer run keeps its own remembered request when an older one ends', async () => {
    let release = () => {}
    const controller = new AbortController()
    onSubmit = () => new Promise((resolve) => { release = () => resolve(json({ ok: true, job: remoteJob({ job_id: 'old' }) })) })
    const old = start(controller.signal)
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    controller.abort()
    const releaseOld = release
    const next = start()
    await vi.waitFor(() => expect(posted).toHaveLength(2))
    releaseOld()
    await expect(old).rejects.toMatchObject({ name: 'AbortError' })
    expect(loadPendingSubmit('b')).toEqual({ clientRequestId: posted[1].client_request_id, cancelled: false })
    release()
    await next
  })
})

describe('findRun', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('only matches a Remote ComfyUI job, and stops when asked to', async () => {
    const fetchMock = vi.fn(async () => json({
      ok: true, jobs: [jobSnapshot({ job_id: 'kie', provider: 'kie', request: { client_request_id: 'r1' } })],
    }))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    const found = findRun('r1', { intervalMs: 1, signal: controller.signal })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())
    controller.abort()
    expect(await found).toBeNull()
  })
})
