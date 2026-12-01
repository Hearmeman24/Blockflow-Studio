import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoteComfyuiError, clearConnection, fetchConnection, fetchReadiness, fetchWorkflows, saveConnection, validateRun } from './api'

function answer(body: unknown, status = 200) {
  const mock = vi.fn(async (...args: [RequestInfo | URL, RequestInit?]) => {
    void args
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const CONNECTION = { status: "configured", configured: true, label: "RunPod …56gh, port 8188", key: "pod-a" }
const WORKFLOW = {
  id: 'test-i2v', version: 1, title: 'Test', output_kind: 'video', digest: 'd1', min_files: 0, loras: null,
  inputs: [{ name: 'prompt', kind: 'text', min: 1, max: 1 }],
  controls: [{ name: 'seed', type: 'seed', label: 'Seed', min: 0, max: 10 }],
}

describe('connection', () => {
  it('reads, saves and clears', async () => {
    const mock = answer({ ok: true, connection: CONNECTION })
    expect(await fetchConnection()).toEqual(CONNECTION)
    expect(await saveConnection('https://pod')).toEqual(CONNECTION)
    expect(await clearConnection()).toEqual(CONNECTION)
    expect(mock.mock.calls.map(([url, init]) => [String(url), init?.method ?? 'GET'])).toEqual([
      ['/api/remote-comfyui/connection', 'GET'],
      ['/api/remote-comfyui/connection', 'PUT'],
      ['/api/remote-comfyui/connection', 'DELETE'],
    ])
    expect(JSON.parse(String(mock.mock.calls[1][1]?.body))).toEqual({ url: 'https://pod' })
  })

  it('refuses a status this build does not know', async () => {
    answer({ ok: true, connection: { ...CONNECTION, status: 'constructor' } })
    await expect(fetchConnection()).rejects.toThrow(/unexpected answer/)
  })
})

describe('workflows and readiness', () => {
  it('reads the workflows and the skipped files', async () => {
    answer({ ok: true, pod: 'pod-a', incomplete: false, workflows: [WORKFLOW], skipped: [{ path: 'a.json', reason: 'Bad.' }] })
    expect(await fetchWorkflows()).toEqual({ pod: 'pod-a', incomplete: false, workflows: [WORKFLOW], skipped: [{ path: 'a.json', reason: 'Bad.' }] })
  })

  it.each([
    { ...WORKFLOW, output_kind: 'audio' },
    { ...WORKFLOW, min_files: undefined },
    { ...WORKFLOW, inputs: [{ name: 'x', kind: 'latent', min: 1, max: 1 }] },
    { ...WORKFLOW, controls: [{ name: 'x', type: 'float', label: 'X' }] },
    { ...WORKFLOW, controls: [{ name: 'x', type: 'integer', label: 'X', min: 1, max: '15', default: 5 }] },
    null,
  ])('refuses a workflow it cannot show: %j', async (workflow) => {
    answer({ ok: true, pod: 'pod-a', incomplete: false, workflows: [workflow], skipped: [] })
    await expect(fetchWorkflows()).rejects.toThrow(/unexpected answer/)
  })

  it('reads readiness for the encoded workflow id', async () => {
    const readiness = { workflow_id: 'a/b', pod: 'pod-a', digest: null, status: 'missing', missing: [{ kind: 'model', name: 'x', where: 'vae' }], message: null, loras: null, loras_truncated: false }
    const mock = answer({ ok: true, readiness })
    expect(await fetchReadiness('a/b')).toEqual(readiness)
    expect(String(mock.mock.calls[0][0])).toBe('/api/remote-comfyui/workflows/a%2Fb/readiness')
  })

  it('refuses a readiness answer for another workflow', async () => {
    answer({ ok: true, readiness: { workflow_id: 'other', pod: 'pod-a', digest: null, status: 'ready', missing: [], message: null, loras: null, loras_truncated: false } })
    await expect(fetchReadiness('mine')).rejects.toThrow(/unexpected answer/)
  })
})

describe('LoRAs', () => {
  const LORAS = { max: 8, min: -2, max_strength: 2, step: 0.05, default: 1 }

  it('reads the limits of a workflow', async () => {
    const workflow = { ...WORKFLOW, loras: LORAS }
    answer({ ok: true, pod: 'pod-a', incomplete: false, workflows: [workflow], skipped: [] })
    expect((await fetchWorkflows()).workflows).toEqual([workflow])
  })

  it.each([undefined, [], { ...LORAS, max: 1.5 }, { ...LORAS, step: '0.05' }, { ...LORAS, default: null }])('refuses limits %j', async (loras) => {
    answer({ ok: true, pod: 'pod-a', incomplete: false, workflows: [{ ...WORKFLOW, loras }], skipped: [] })
    await expect(fetchWorkflows()).rejects.toThrow(/unexpected answer/)
  })

  it.each([{ loras: [1], loras_truncated: false }, { loras: undefined, loras_truncated: false }, { loras: [], loras_truncated: null }])(
    'refuses names %j', async (names) => {
      answer({ ok: true, readiness: { workflow_id: 'a', pod: 'p', digest: null, status: 'ready', missing: [], message: null, ...names } })
      await expect(fetchReadiness('a')).rejects.toThrow(/unexpected answer/)
    },
  )
})

describe('validateRun', () => {
  const CHECK = { workflow_id: 'a', pod: 'pod-a', digest: 'd1', inputs: {}, settings: {}, loras: [], pending_inputs: ['image'] }
  const READY = {
    workflow_id: 'a', pod: 'pod-a', digest: 'd1', status: 'ready', missing: [], message: null, loras: ['x'], loras_truncated: false,
  }
  const signal = () => new AbortController().signal

  it('sends the check once and gives the readiness', async () => {
    const mock = answer({ ok: true, readiness: READY })
    expect(await validateRun(CHECK, signal())).toEqual(READY)
    expect(mock.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([['/api/remote-comfyui/runs/validate', 'POST']])
    expect(JSON.parse(String(mock.mock.calls[0][1]?.body))).toEqual(CHECK)
  })

  it.each([{ ok: true }, { ok: true, readiness: { ...READY, workflow_id: 'b' } }, { ok: true, readiness: { ...READY, status: 'missing' } }])(
    'never takes %j as a pass', async (body) => {
      answer(body)
      await expect(validateRun(CHECK, signal())).rejects.toThrow(/unexpected answer/)
    },
  )

  it('a Stop is an AbortError, also while the answer is being read', async () => {
    const controller = new AbortController()
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      json: () => new Promise((_resolve, reject) => {
        controller.abort()
        reject(new DOMException('Aborted', 'AbortError'))
      }),
    }))
    await expect(validateRun(CHECK, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    const mock = answer({ ok: true, readiness: READY })
    await expect(validateRun(CHECK, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(mock).not.toHaveBeenCalled()
  })
})

describe('errors', () => {
  it('carries the backend message and kind', async () => {
    answer({ ok: false, error: "Can't connect.", kind: 'unreachable' }, 502)
    const err = await fetchWorkflows().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RemoteComfyuiError)
    expect(err).toMatchObject({ message: "Can't connect.", kind: 'unreachable' })
  })

  it('is readable when BlockFlow answers something else', async () => {
    answer('<html>', 500)
    await expect(fetchWorkflows()).rejects.toThrow(/HTTP 500/)
    answer({ ok: true })
    await expect(fetchWorkflows()).rejects.toThrow(/unexpected answer/)
  })
})
