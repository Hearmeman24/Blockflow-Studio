import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import '@/components/pipeline/custom_blocks/_register'
import { getBlockDef } from '@/lib/pipeline/registry'
import { getRunBlockers } from '@/lib/pipeline/run-blockers'
import type { Readiness, RemoteConnection, RemoteWorkflow } from '@/lib/remote-comfyui/types'
import { blockProps, latestExecute, renderGenerationBlock } from '@/test-utils/byok-harness'

const URL_TEXT = 'https://abc123def456gh-8188.proxy.runpod.net'
const CONFIGURED: RemoteConnection = { status: 'configured', configured: true, label: 'RunPod …56gh, port 8188' }
const NONE: RemoteConnection = { status: 'not_configured', configured: false, label: null }
const I2V: RemoteWorkflow = {
  id: 'i2v', version: 1, title: 'Image to Video', output_kind: 'video',
  inputs: [{ name: 'prompt', kind: 'text', required: true }, { name: 'image', kind: 'image', required: true }],
  controls: [
    { name: 'aspect_ratio', type: 'select', label: 'Aspect ratio', options: ['1:1', '9:16'], default: '9:16' },
    { name: 'duration', type: 'integer', label: 'Duration', unit: 's', min: 1, max: 15, default: 5 },
    { name: 'seed', type: 'seed', label: 'Seed', min: 0, max: Number.MAX_SAFE_INTEGER },
  ],
}
const UPSCALE: RemoteWorkflow = {
  id: 'upscale', version: 1, title: 'Upscale', output_kind: 'image', controls: [],
  inputs: [{ name: 'image', kind: 'image', required: true }],
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status })
}

/** A backend whose answers a test can change. */
function backend() {
  const state = {
    connection: CONFIGURED,
    workflows: [I2V, UPSCALE],
    skipped: [] as { path: string; reason: string }[],
    listError: null as string | null,
    readiness: { status: 'ready', missing: [], message: null } as Omit<Readiness, 'workflow_id'>,
    hold: {} as Record<string, Promise<void>>,
    holdList: undefined as Promise<void> | undefined,
    calls: [] as string[],
  }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    state.calls.push(`${method} ${url}`)
    if (url === '/api/remote-comfyui/connection') {
      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { url: string }
        if (body.url !== URL_TEXT) return json({ ok: false, error: 'Paste the address RunPod shows.', kind: 'validation' }, 422)
        state.connection = CONFIGURED
      }
      if (method === 'DELETE') state.connection = NONE
      return json({ ok: true, connection: state.connection })
    }
    if (url === '/api/remote-comfyui/workflows') {
      // Decided now, so a held answer is the one from before.
      const answer = state.listError
        ? json({ ok: false, error: state.listError, kind: 'unreachable' }, 502)
        : json({ ok: true, workflows: state.workflows, skipped: state.skipped })
      await state.holdList
      return answer
    }
    const match = /^\/api\/remote-comfyui\/workflows\/([^/]+)\/readiness$/.exec(url)
    if (match) {
      const answer = { ...state.readiness }
      await state.hold[match[1]]
      return json({ ok: true, readiness: { workflow_id: match[1], ...answer } })
    }
    return json({ ok: true, prompts: [] })
  }))
  return state
}

const def = () => getBlockDef('remoteComfyui')!
const save = (key: string, value: unknown) => sessionStorage.setItem(`block_rc_${key}`, JSON.stringify(value))
const saved = (key: string) => JSON.parse(sessionStorage.getItem(`block_rc_${key}`) ?? 'null')

const LIST = 'GET /api/remote-comfyui/workflows'
const CHECK = 'GET /api/remote-comfyui/workflows/i2v/readiness'
const refreshButton = () => screen.getByRole('button', { name: 'Refresh workflows' })

/** A promise and the function that resolves it. */
function held() {
  let release = () => {}
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

function renderBlock(props = blockProps('rc')) {
  return { props, ...renderGenerationBlock(def().component, props) }
}

describe('Remote ComfyUI block', () => {
  let api: ReturnType<typeof backend>

  beforeEach(() => {
    sessionStorage.clear()
    api = backend()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('is hidden for now, takes every kind optionally and spawns no loader', () => {
    expect(def()).toMatchObject({ label: 'Remote ComfyUI', advanced: true, role: 'video' })
    expect(def().inputs.map((p) => [p.name, p.kind, p.required])).toEqual([
      ['text', 'text', false], ['image', 'image', false], ['video', 'video', false], ['audio', 'audio', false],
    ])
    expect(def().outputs.map((p) => [p.name, p.kind])).toEqual([['image', 'image'], ['video', 'video']])
    expect(def().starterPrereqs).toBeUndefined()
    expect(def().suggestedUpstream).toContain('textToImage')
    expect(def().configKeys).toEqual(['workflow_id', 'prompt', 'use_upstream_prompt', 'settings'])
  })

  it('connects with a pasted address, then finds workflows by itself and stores no URL', async () => {
    api.connection = NONE
    renderBlock()
    const field = await screen.findByLabelText('Pod address')
    expect(api.calls.some((c) => c.includes('/workflows'))).toBe(false)
    fireEvent.change(field, { target: { value: URL_TEXT } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(await screen.findByText(CONFIGURED.label!)).toBeInTheDocument()
    await screen.findByLabelText('Workflow')
    expect(api.calls).toContain('GET /api/remote-comfyui/workflows')
    expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain('proxy.runpod.net')
    expect(document.body.innerHTML).not.toContain('abc123def456gh')
  })

  it('shows a refused address next to its field', async () => {
    api.connection = NONE
    renderBlock()
    const field = await screen.findByLabelText('Pod address')
    fireEvent.change(field, { target: { value: 'http://nope' } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(field).toHaveAccessibleDescription('Paste the address RunPod shows.'))
    expect(field).toBeInvalid()
  })

  it('asks for the address again when the stored one is not valid', async () => {
    api.connection = { status: 'invalid', configured: false, label: null }
    renderBlock()
    expect(await screen.findByLabelText('Pod address')).toBeInTheDocument()
    expect(screen.getByText(/saved address is not valid/)).toBeInTheDocument()
    expect(api.calls.some((c) => c.includes('/workflows'))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(screen.queryByText(/saved address is not valid/)).toBeNull())
  })

  it('shares one connection: disconnecting in one block disconnects the others', async () => {
    const { props } = renderBlock()
    cleanup()
    const Component = def().component
    const Both = () => (
      <>
        <section aria-label="one"><Component {...props} /></section>
        <section aria-label="two"><Component {...blockProps('rc2')} /></section>
      </>
    )
    renderGenerationBlock(Both, props)
    const one = within(screen.getByRole('region', { name: 'one' }))
    const two = within(screen.getByRole('region', { name: 'two' }))
    await two.findByText(CONFIGURED.label!)
    fireEvent.click(await one.findByRole('button', { name: 'Disconnect' }))
    expect(await two.findByLabelText('Pod address')).toBeInTheDocument()
  })

  it('reads the workflows again when a new address is saved, also when its label is the same', async () => {
    renderBlock()
    await screen.findByLabelText('Workflow')
    api.workflows = []
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    fireEvent.change(screen.getByLabelText('Pod address'), { target: { value: URL_TEXT } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(await screen.findByText(/No labelled workflows/)).toBeInTheDocument()
  })

  it('shows the chosen workflow: its controls, Ready, the note and the output hint', async () => {
    save('workflow_id', 'i2v')
    const { props } = renderBlock()
    expect(await screen.findByText('Ready')).toBeInTheDocument()
    expect(screen.getByLabelText('Aspect ratio')).toHaveTextContent('9:16')
    const duration = screen.getByLabelText('Duration (s)')
    expect(duration).toHaveValue(5)
    expect(duration).toHaveAttribute('min', '1')
    expect(duration).toHaveAttribute('max', '15')
    expect(screen.getByRole('switch', { name: 'Random seed each run' })).toBeChecked()
    expect(screen.queryByLabelText('Seed')).toBeNull()
    expect(screen.getByText(/Edits made in ComfyUI/)).toBeInTheDocument()
    expect(screen.getByText(/Needs an image from a block before this one/)).toBeInTheDocument()
    expect(props.setOutputHint).toHaveBeenLastCalledWith('video')
  })

  it('names what is missing', async () => {
    save('workflow_id', 'i2v')
    api.readiness = {
      status: 'missing', message: null,
      missing: [
        { kind: 'node', name: 'SomeNode', where: null },
        { kind: 'model', name: 'x.safetensors', where: 'vae' },
        { kind: 'option', name: '21:9', where: 'Aspect ratio' },
      ],
    }
    renderBlock()
    expect(await screen.findByTestId('remote-readiness')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('remote-readiness')).toHaveTextContent(
      'Missing: SomeNode, x.safetensors (vae), Aspect ratio "21:9"',
    ))
  })

  it.each([
    ['cannot_connect', "Can't connect to ComfyUI."],
    ['unavailable', 'This workflow is not on the connected pod.'],
  ] as const)('shows %s with its reason', async (status, message) => {
    save('workflow_id', 'i2v')
    api.readiness = { status, missing: [], message }
    renderBlock()
    await waitFor(() => expect(screen.getByTestId('remote-readiness')).toHaveTextContent(message))
  })

  it("never shows one workflow's readiness for another", async () => {
    save('workflow_id', 'i2v')
    renderBlock()
    await screen.findByText('Ready')
    let release = () => {}
    api.hold.upscale = new Promise<void>((resolve) => { release = resolve })
    fireEvent.click(screen.getByLabelText('Workflow'))
    fireEvent.click(await screen.findByRole('option', { name: /Upscale/ }))
    await waitFor(() => expect(screen.getByTestId('remote-readiness')).toHaveTextContent('Checking'))
    expect(screen.queryByText('Ready')).toBeNull()
    expect(saved('workflow_id')).toBe('upscale')
    await act(async () => release())
    expect(await screen.findByText('Ready')).toBeInTheDocument()
  })

  it('refresh reads the list and the readiness again', async () => {
    save('workflow_id', 'i2v')
    renderBlock()
    await screen.findByText('Ready')
    api.readiness = { status: 'cannot_connect', missing: [], message: "Can't connect to ComfyUI." }
    const before = api.calls.length
    fireEvent.click(refreshButton())
    expect(screen.queryByText('Ready')).toBeNull()
    await waitFor(() => expect(screen.getByTestId('remote-readiness')).toHaveTextContent("Can't connect"))
    expect(api.calls.slice(before)).toEqual([LIST, CHECK])
  })

  it('keeps every field and value during a refresh, says Checking, and checks once after the list arrives', async () => {
    save('workflow_id', 'i2v')
    save('prompt', 'my own')
    renderBlock()
    await screen.findByText('Ready')
    const duration = screen.getByLabelText('Duration (s)')
    const prompt = screen.getByLabelText('Prompt')
    fireEvent.change(duration, { target: { value: '9' } })
    const list = held()
    api.holdList = list.promise
    const before = api.calls.length

    fireEvent.click(refreshButton())
    expect(screen.queryByText('Ready')).toBeNull()
    expect(screen.getByTestId('remote-readiness')).toHaveTextContent('Checking')
    expect(refreshButton()).toBeDisabled()
    expect(screen.getByLabelText('Workflow')).toHaveTextContent('Image to Video')
    // The same elements, so what the user is typing and their focus are kept.
    expect(screen.getByLabelText('Duration (s)')).toBe(duration)
    expect(screen.getByLabelText('Prompt')).toBe(prompt)
    expect(screen.getByLabelText('Aspect ratio')).toBeInTheDocument()
    fireEvent.change(prompt, { target: { value: 'edited meanwhile' } })
    fireEvent.click(refreshButton())
    expect(api.calls.slice(before)).toEqual([LIST])

    await act(async () => list.release())
    expect(await screen.findByText('Ready')).toBeInTheDocument()
    expect(refreshButton()).toBeEnabled()
    expect(screen.getByLabelText('Prompt')).toBe(prompt)
    expect(prompt).toHaveValue('edited meanwhile')
    expect(duration).toHaveValue(9)
    expect(api.calls.slice(before)).toEqual([LIST, CHECK])
  })

  it('a refresh drops a readiness answer that was still on its way', async () => {
    save('workflow_id', 'i2v')
    const old = held()
    api.hold.i2v = old.promise
    renderBlock()
    await waitFor(() => expect(api.calls).toContain(CHECK))
    const list = held()
    api.holdList = list.promise
    fireEvent.click(refreshButton())
    await act(async () => old.release())
    expect(screen.getByTestId('remote-readiness')).toHaveTextContent('Checking')
    api.readiness = { status: 'cannot_connect', missing: [], message: "Can't connect to ComfyUI." }
    await act(async () => list.release())
    expect(await screen.findByText("Can't connect to ComfyUI.")).toBeInTheDocument()
    expect(api.calls.filter((c) => c === CHECK)).toHaveLength(2)
  })

  it('a failed refresh keeps the fields, shows its error once and no old result, and then recovers', async () => {
    save('workflow_id', 'i2v')
    renderBlock()
    await screen.findByText('Ready')
    const duration = screen.getByLabelText('Duration (s)')
    fireEvent.change(duration, { target: { value: '9' } })
    api.listError = "Can't connect to ComfyUI."
    const before = api.calls.length
    fireEvent.click(refreshButton())

    expect(await screen.findAllByText("Can't connect to ComfyUI.")).toHaveLength(1)
    expect(screen.queryByText('Ready')).toBeNull()
    expect(screen.queryByTestId('remote-readiness')).toBeNull()
    expect(screen.getByLabelText('Workflow')).toHaveTextContent('Image to Video')
    expect(screen.getByLabelText('Prompt')).toBeInTheDocument()
    expect(screen.getByLabelText('Duration (s)')).toBe(duration)
    expect(duration).toHaveValue(9)
    expect(api.calls.slice(before)).toEqual([LIST])

    api.listError = null
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Ready')).toBeInTheDocument()
    expect(screen.queryByText("Can't connect to ComfyUI.")).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(screen.getByLabelText('Duration (s)')).toBe(duration)
    expect(api.calls.slice(before)).toEqual([LIST, LIST, CHECK])
  })

  it('keeps a workflow selected that is gone after a refresh', async () => {
    save('workflow_id', 'i2v')
    const { props } = renderBlock()
    await screen.findByText('Ready')
    api.workflows = [UPSCALE]
    api.readiness = { status: 'unavailable', missing: [], message: 'This workflow is not on the connected pod.' }
    const before = api.calls.length
    fireEvent.click(refreshButton())
    await waitFor(() => expect(screen.getByLabelText('Workflow')).toHaveTextContent('i2v (not available)'))
    expect(await screen.findByText('This workflow is not on the connected pod.')).toBeInTheDocument()
    expect(saved('workflow_id')).toBe('i2v')
    expect(screen.queryByLabelText('Duration (s)')).toBeNull()
    expect(props.setOutputHint).toHaveBeenLastCalledWith('')
    expect(api.calls.slice(before)).toEqual([LIST, CHECK])
  })

  it('a new pod resets the block during a refresh, and the old pod\'s late answer is dropped', async () => {
    save('workflow_id', 'i2v')
    renderBlock()
    await screen.findByText('Ready')
    const oldPod = held()
    api.holdList = oldPod.promise
    fireEvent.click(refreshButton())
    const newPod = held()
    api.holdList = newPod.promise
    api.workflows = [UPSCALE]
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    fireEvent.change(screen.getByLabelText('Pod address'), { target: { value: URL_TEXT } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(screen.queryByLabelText('Duration (s)')).toBeNull())
    await act(async () => oldPod.release())
    expect(screen.queryByLabelText('Duration (s)')).toBeNull()
    expect(screen.queryByLabelText('Workflow')).toBeNull()
    await act(async () => newPod.release())
    await waitFor(() => expect(screen.getByLabelText('Workflow')).toHaveTextContent('i2v (not available)'))
  })

  it("shows why the list can't be read, keeps the choice, and can try again", async () => {
    save('workflow_id', 'i2v')
    api.listError = "Can't connect to ComfyUI."
    const { props } = renderBlock()
    expect(await screen.findByText("Can't connect to ComfyUI.")).toBeInTheDocument()
    expect(saved('workflow_id')).toBe('i2v')
    expect(props.setOutputHint).not.toHaveBeenCalled()
    api.listError = null
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Ready')).toBeInTheDocument()
  })

  it.each(['gone', 'constructor'])('keeps the unknown workflow id %s visible and never switches to another', async (id) => {
    save('workflow_id', id)
    api.readiness = { status: 'unavailable', missing: [], message: 'This workflow is not on the connected pod.' }
    const { props } = renderBlock()
    await waitFor(() => expect(screen.getByLabelText('Workflow')).toHaveTextContent(`${id} (not available)`))
    await waitFor(() => expect(screen.getByTestId('remote-readiness')).toHaveTextContent('not on the connected pod'))
    expect(saved('workflow_id')).toBe(id)
    expect(screen.queryByLabelText('Duration (s)')).toBeNull()
    expect(props.setOutputHint).toHaveBeenLastCalledWith('')
  })

  it('does not choose a workflow for the user', async () => {
    api.workflows = [I2V]
    renderBlock()
    await waitFor(() => expect(screen.getByLabelText('Workflow')).toHaveTextContent('Choose a workflow'))
    expect(api.calls.some((c) => c.includes('/readiness'))).toBe(false)
    expect(saved('workflow_id')).toBeNull()
  })

  it('lists skipped files in the header warning', async () => {
    api.skipped = [{ path: 'bad.json', reason: 'schema must be 1.' }]
    const { props } = renderBlock()
    await waitFor(() => expect(props.setHeaderWarnings).toHaveBeenLastCalledWith([
      expect.objectContaining({ message: 'Skipped bad.json: schema must be 1.' }),
    ]))
  })

  it.each(['0', '16', '1.5', ''])('keeps a duration of "%s" as typed, with the error next to it', async (text) => {
    save('workflow_id', 'i2v')
    renderBlock()
    const duration = await screen.findByLabelText('Duration (s)')
    fireEvent.change(duration, { target: { value: text } })
    expect(duration).toHaveDisplayValue(text)
    expect(duration).toBeInvalid()
    expect(duration).toHaveAccessibleDescription('Duration must be a whole number from 1 to 15.')
    fireEvent.change(duration, { target: { value: '15' } })
    expect(duration).toBeValid()
    expect(saved('settings')).toEqual({ i2v: { duration: 15 } })
  })

  it('keeps a saved option the workflow no longer offers, with an error', async () => {
    save('workflow_id', 'i2v')
    save('settings', { i2v: { aspect_ratio: '4:3' } })
    renderBlock()
    const select = await screen.findByLabelText('Aspect ratio')
    expect(select).toHaveTextContent('4:3')
    expect(select).toHaveAccessibleDescription('Aspect ratio must be one of the listed options.')
    expect(saved('settings')).toEqual({ i2v: { aspect_ratio: '4:3' } })
  })

  it('a fixed seed replaces the random one, with its limits checked', async () => {
    save('workflow_id', 'i2v')
    renderBlock()
    fireEvent.click(await screen.findByRole('switch', { name: 'Random seed each run' }))
    const field = screen.getByLabelText('Seed')
    expect(field).toBeValid()
    expect(Number.isSafeInteger(saved('settings').i2v.seed)).toBe(true)
    fireEvent.change(field, { target: { value: '9007199254740992' } })
    expect(field).toBeInvalid()
    fireEvent.change(field, { target: { value: '9007199254740991' } })
    expect(field).toBeValid()
    fireEvent.click(screen.getByRole('switch', { name: 'Random seed each run' }))
    expect(screen.queryByLabelText('Seed')).toBeNull()
    expect(saved('settings')).toEqual({ i2v: { seed: null } })
  })

  it('takes the prompt from upstream by default when there is one, and keeps the own prompt', async () => {
    save('workflow_id', 'i2v')
    save('prompt', 'my own')
    const props = blockProps('rc')
    props.hasUpstreamProducer = vi.fn(() => true)
    renderBlock(props)
    expect(await screen.findByText(/Uses the prompt from/)).toBeInTheDocument()
    expect(screen.queryByText(/Needs an image/)).toBeNull()
    fireEvent.click(screen.getByRole('switch', { name: 'Use the upstream prompt' }))
    expect(screen.getByLabelText('Prompt')).toHaveValue('my own')
    expect(saved('use_upstream_prompt')).toBe(false)
  })

  it('has no prompt field for a workflow without one', async () => {
    save('workflow_id', 'upscale')
    renderBlock()
    await screen.findByText('Ready')
    expect(screen.queryByLabelText('Prompt')).toBeNull()
  })

  it('cannot run yet, and stops the pipeline before an earlier block can spend anything', async () => {
    const { props, unmount } = renderBlock()
    await expect(latestExecute(props)({}, new AbortController().signal)).rejects.toThrow(/can't run workflows yet/)
    expect(getRunBlockers('rc')).toEqual(["can't run workflows yet"])
    expect(props.setOutput).not.toHaveBeenCalled()
    unmount()
    expect(getRunBlockers('rc')).toEqual([])
  })
})
