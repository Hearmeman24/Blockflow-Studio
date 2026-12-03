/**
 * Test harness for the Remote ComfyUI block: a fetch mock of its routes and of
 * the job store, whose answers a test can change, and a fake event stream.
 * Test-only.
 */
import './ui-sdk-jsdom'
import { useState, type ComponentType, type ReactNode } from 'react'
import { fireEvent, render, screen, type Screen } from '@testing-library/react'
import { SWRConfig } from 'swr'
import { vi } from 'vitest'
import type { BlockComponentProps } from '@/lib/pipeline/registry'
import type { JobSnapshot } from '@/lib/types'
import type { Readiness, RemoteConnection, RemoteWorkflow } from '@/lib/remote-comfyui/types'
import { jobSnapshot } from './byok-harness'

export const URL_TEXT = 'https://abc123def456gh-8188.proxy.runpod.net'
export const CONFIGURED: RemoteConnection = {
  status: 'configured', configured: true, label: 'RunPod …56gh, port 8188', key: 'pod-a',
}
/** Another pod whose masked label is the same. */
export const SAME_LABEL: RemoteConnection = { ...CONFIGURED, key: 'pod-b' }
export const NONE: RemoteConnection = { status: 'not_configured', configured: false, label: null, key: null }

export const I2V: RemoteWorkflow = {
  id: 'i2v', version: 1, title: 'Image to Video', output_kind: 'video', digest: 'i2v-1', min_files: 0, loras: null,
  inputs: [{ name: 'prompt', kind: 'text', min: 1, max: 1 }, { name: 'image', kind: 'image', min: 1, max: 1 }],
  controls: [
    { name: 'aspect_ratio', type: 'select', label: 'Aspect ratio', options: ['1:1', '9:16'], default: '9:16' },
    { name: 'duration', type: 'integer', label: 'Duration', unit: 's', min: 1, max: 15, default: 5 },
    { name: 'seed', type: 'seed', label: 'Seed', min: 0, max: Number.MAX_SAFE_INTEGER },
  ],
}
export const UPSCALE: RemoteWorkflow = {
  id: 'upscale', version: 1, title: 'Upscale', output_kind: 'image', digest: 'up-1', min_files: 0, loras: null, controls: [],
  inputs: [{ name: 'image', kind: 'image', min: 1, max: 1 }],
}

/** A prompt and no files. */
export const T2V: RemoteWorkflow = {
  ...I2V, id: 't2v', title: 'Text to Video', digest: 't2v-1', controls: [],
  inputs: [{ name: 'prompt', kind: 'text', min: 1, max: 1 }],
}
/** Up to nine images, three videos and three audio files, and at least one of them. */
export const R2V: RemoteWorkflow = {
  ...T2V, id: 'r2v', title: 'References to Video', digest: 'r2v-1', min_files: 1,
  inputs: [
    { name: 'prompt', kind: 'text', min: 1, max: 1 },
    { name: 'images', kind: 'image', min: 0, max: 9, mention: '<Picture {n}>' },
    { name: 'videos', kind: 'video', min: 0, max: 3, mention: '<Video {n}>' },
    { name: 'audio', kind: 'audio', min: 0, max: 3, mention: '<Audio {n}>' },
  ],
}

/** `I2V` with LoRAs: at most three. */
export const WITH_LORAS: RemoteWorkflow = {
  ...I2V, loras: { max: 3, min: -2, max_strength: 2, step: 0.05, default: 1 },
}
export const LORAS = ['chars/alice_epoch_0010.safetensors', 'chars/alice_epoch_0020.safetensors', 'film.safetensors', 'grain.safetensors']

export const CONNECTION = 'GET /api/remote-comfyui/connection'
export const LIST = 'GET /api/remote-comfyui/workflows'
export const CHECK = 'GET /api/remote-comfyui/workflows/i2v/readiness'
export const RUN = 'POST /api/remote-comfyui/runs'

export function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** A promise and the function that resolves it. */
export function held() {
  let release = () => {}
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

export interface RunBody {
  workflow_id: string
  pod: string
  digest: string
  inputs: Record<string, string | string[]>
  settings: Record<string, unknown>
  loras: Array<{ name: string; strength: number }>
  client_request_id: string
}

/** The block with its header actions, as the block card shows them. */
export function WithHeader({ component: Component, props }: {
  component: ComponentType<BlockComponentProps>
  props: BlockComponentProps
}) {
  const [header, setHeader] = useState<ReactNode>(null)
  return <>{header}<Component {...props} setHeaderActions={setHeader} /></>
}

/** Open the connection menu in the block's header. */
export function openConnection(scope: Pick<Screen, 'getByRole'> = screen) {
  fireEvent.click(scope.getByRole('button', { name: 'Manage connection' }))
}

/** Render with a fresh SWR cache that reads again on every focus (SWR skips a focus soon after a load). */
export function renderRemote(Component: ComponentType<BlockComponentProps>, props: BlockComponentProps) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, focusThrottleInterval: 0 }}>
      <WithHeader component={Component} props={props} />
    </SWRConfig>,
  )
}

/** The job the backend makes for a run request. */
export function remoteJob(body: Partial<RunBody> = {}, over: Partial<JobSnapshot> = {}): JobSnapshot {
  return jobSnapshot({
    job_id: 'job-1', provider: 'remote_comfyui', model: body.workflow_id ?? 'i2v', mode: 'workflow', status: 'RUNNING',
    message: 'Queued', updated_at: 1,
    request: {
      workflow_id: body.workflow_id ?? 'i2v', workflow_version: 1, workflow_title: 'Image to Video',
      inputs: body.inputs ?? {}, settings: { ...body.settings, seed: body.settings?.seed ?? 4242 }, loras: body.loras ?? [],
      client_request_id: body.client_request_id ?? null, output: { node: '119', kind: 'video' },
    },
    ...over,
  })
}

export const DONE: Partial<JobSnapshot> = {
  status: 'COMPLETED', message: 'Done', progress: null, updated_at: 100,
  outputs: [{
    kind: 'video', url: '/outputs/remote_comfyui/job-1_1.mp4', local_url: '/outputs/remote_comfyui/job-1_1.mp4',
  }],
}

export function remoteBackend() {
  const state = {
    connection: CONFIGURED,
    /** What saving an address gives. */
    nextConnection: CONFIGURED,
    workflows: [I2V, UPSCALE],
    skipped: [] as { path: string; reason: string }[],
    incomplete: false,
    /** The pod the list and readiness say they are from; the connected one by default. */
    answersFrom: null as string | null,
    listError: null as string | null,
    readiness: { status: 'ready', missing: [], message: null } as Pick<Readiness, 'status' | 'missing' | 'message'>,
    /** The digest readiness reports; the listed workflow's by default. */
    checkedDigest: undefined as string | null | undefined,
    onCheck: undefined as (() => void) | undefined,
    /** A readiness request that fails. */
    checkError: null as string | null,
    /** The LoRAs readiness lists; null when it could not read them. */
    loras: LORAS as string[] | null,
    lorasTruncated: false,
    /** Every /runs/validate request, and its answer (ready by default). */
    checks: [] as Array<RunBody & { pending_inputs: string[] }>,
    onValidate: undefined as
      ((body: RunBody & { pending_inputs: string[] }, signal: AbortSignal | null) => Response | Promise<Response>) | undefined,
    hold: {} as Record<string, Promise<void>>,
    holdList: undefined as Promise<void> | undefined,
    calls: [] as string[],
    runs: [] as RunBody[],
    /** The answer to a run request; by default it starts `job`. */
    onRun: undefined as ((body: RunBody) => Response | Promise<Response>) | undefined,
    /** Every job the store holds. */
    jobs: [] as JobSnapshot[],
    /** A cancel request does this to the job. */
    onCancel: (job: JobSnapshot): JobSnapshot => ({ ...job, status: 'CANCELLED', message: 'Cancelled', updated_at: job.updated_at + 1 }),
    /** Change a job as the worker does. */
    update(over: Partial<JobSnapshot>, jobId = 'job-1') {
      state.jobs = state.jobs.map((j) => (j.job_id === jobId ? { ...j, updated_at: j.updated_at + 1, ...over } : j))
      return state.jobs.find((j) => j.job_id === jobId)!
    },
    accept(body: RunBody, over: Partial<JobSnapshot> = {}) {
      const job = remoteJob(body, { job_id: `job-${state.jobs.length + 1}`, ...over })
      state.jobs = [job, ...state.jobs]
      return job
    },
    count: (call: string) => state.calls.filter((c) => c === call).length,
  }

  const answer = async (url: string, method: string, init?: RequestInit): Promise<Response | null> => {
    if (url === '/api/remote-comfyui/connection') {
      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { url: string }
        if (body.url !== URL_TEXT) return json({ ok: false, error: 'Paste the address RunPod shows.', kind: 'validation' }, 422)
        state.connection = state.nextConnection
      }
      if (method === 'DELETE') state.connection = NONE
      return json({ ok: true, connection: state.connection })
    }
    if (url === '/api/remote-comfyui/workflows') {
      // Decided now, so a held answer is the one from before.
      const reply = state.listError
        ? json({ ok: false, error: state.listError, kind: 'unreachable' }, 502)
        : json({
            ok: true, pod: state.answersFrom ?? state.connection.key, incomplete: state.incomplete,
            workflows: state.workflows, skipped: state.skipped,
          })
      await state.holdList
      return reply
    }
    const check = /^\/api\/remote-comfyui\/workflows\/([^/]+)\/readiness$/.exec(url)
    if (check) {
      const id = check[1]
      const digest = state.checkedDigest === undefined
        ? state.workflows.find((w) => w.id === id)?.digest ?? null
        : state.checkedDigest
      const readiness = {
        workflow_id: id, pod: state.answersFrom ?? state.connection.key, digest, ...state.readiness,
        loras: state.workflows.find((w) => w.id === id)?.loras ? state.loras : null, loras_truncated: state.lorasTruncated,
      }
      const failed = state.checkError
      state.onCheck?.()
      await state.hold[id]
      return failed ? json({ ok: false, error: failed, kind: 'network' }, 500) : json({ ok: true, readiness })
    }
    if (url === '/api/remote-comfyui/runs/validate') {
      const body = JSON.parse(String(init?.body)) as RunBody & { pending_inputs: string[] }
      state.checks.push(body)
      const reply = state.onValidate?.(body, init?.signal ?? null) ?? json({ ok: true, readiness: {
        workflow_id: body.workflow_id, pod: body.pod, digest: body.digest, ...state.readiness,
        loras: state.loras, loras_truncated: state.lorasTruncated,
      } })
      return reply
    }
    if (url === '/api/remote-comfyui/runs') {
      const body = JSON.parse(String(init?.body)) as RunBody
      state.runs.push(body)
      return state.onRun ? state.onRun(body) : json({ ok: true, job: state.accept(body) })
    }
    const cancel = /^\/api\/jobs\/([^/]+)\/cancel$/.exec(url)
    if (cancel) {
      state.jobs = state.jobs.map((j) => (j.job_id === cancel[1] ? state.onCancel(j) : j))
      return json({ ok: true, job: state.jobs.find((j) => j.job_id === cancel[1]) })
    }
    if (url.startsWith('/api/jobs?')) return json({ ok: true, jobs: state.jobs })
    if (url.startsWith('/api/jobs/')) {
      const job = state.jobs.find((j) => `/api/jobs/${j.job_id}` === url)
      return job ? json({ ok: true, job }) : json({ ok: false, error: 'Job not found' }, 404)
    }
    return null
  }

  const handle = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response | null> => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    state.calls.push(`${method} ${url}`)
    return answer(url, method, init)
  }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (
    (await handle(input, init)) ?? json({ ok: true, prompts: [] })
  )))
  return Object.assign(state, { handle })
}

export type RemoteBackend = ReturnType<typeof remoteBackend>

/** Stub `EventSource`; `emit` sends a job to every open stream. */
export function fakeEvents() {
  const streams: Array<{ closed: boolean; onmessage: ((e: { data: string }) => void) | null }> = []
  vi.stubGlobal('EventSource', class {
    onmessage: ((e: { data: string }) => void) | null = null
    closed = false
    constructor() {
      streams.push(this)
    }
    close() {
      this.closed = true
    }
  })
  return {
    open: () => streams.filter((s) => !s.closed).length,
    emit: (job: JobSnapshot) => {
      for (const s of streams) if (!s.closed) s.onmessage?.({ data: JSON.stringify({ type: 'job', job }) })
    },
  }
}
