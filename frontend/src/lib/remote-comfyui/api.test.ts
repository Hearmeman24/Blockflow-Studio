import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoteComfyuiError, clearConnection, fetchConnection, fetchReadiness, fetchWorkflows, saveConnection } from './api'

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

const CONNECTION = { status: 'configured', configured: true, label: 'RunPod …56gh, port 8188' }
const WORKFLOW = {
  id: 'test-i2v', version: 1, title: 'Test', output_kind: 'video',
  inputs: [{ name: 'prompt', kind: 'text', required: true }],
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
    answer({ ok: true, workflows: [WORKFLOW], skipped: [{ path: 'a.json', reason: 'Bad.' }] })
    expect(await fetchWorkflows()).toEqual({ workflows: [WORKFLOW], skipped: [{ path: 'a.json', reason: 'Bad.' }] })
  })

  it.each([
    { ...WORKFLOW, output_kind: 'audio' },
    { ...WORKFLOW, inputs: [{ name: 'x', kind: 'latent', required: true }] },
    { ...WORKFLOW, controls: [{ name: 'x', type: 'float', label: 'X' }] },
    { ...WORKFLOW, controls: [{ name: 'x', type: 'integer', label: 'X', min: 1, max: '15', default: 5 }] },
    null,
  ])('refuses a workflow it cannot show: %j', async (workflow) => {
    answer({ ok: true, workflows: [workflow], skipped: [] })
    await expect(fetchWorkflows()).rejects.toThrow(/unexpected answer/)
  })

  it('reads readiness for the encoded workflow id', async () => {
    const readiness = { workflow_id: 'a/b', status: 'missing', missing: [{ kind: 'model', name: 'x', where: 'vae' }], message: null }
    const mock = answer({ ok: true, readiness })
    expect(await fetchReadiness('a/b')).toEqual(readiness)
    expect(String(mock.mock.calls[0][0])).toBe('/api/remote-comfyui/workflows/a%2Fb/readiness')
  })

  it('refuses a readiness answer for another workflow', async () => {
    answer({ ok: true, readiness: { workflow_id: 'other', status: 'ready', missing: [], message: null } })
    await expect(fetchReadiness('mine')).rejects.toThrow(/unexpected answer/)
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
