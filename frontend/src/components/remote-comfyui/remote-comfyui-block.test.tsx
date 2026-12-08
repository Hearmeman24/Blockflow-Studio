import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@/components/pipeline/custom_blocks/_register'
import { getBlockDef } from '@/lib/pipeline/registry'
import { getRunBlockers } from '@/lib/pipeline/run-blockers'
import { blockProps, latestExecute } from '@/test-utils/byok-harness'
import {
  CHECK, CONFIGURED, CONNECTION, I2V, LIST, NONE, SAME_LABEL, UPSCALE, URL_TEXT, WithHeader, held, openConnection, remoteBackend, renderRemote,
  type RemoteBackend,
} from '@/test-utils/remote-comfyui-harness'

const def = () => getBlockDef('remoteComfyui')!
const save = (key: string, value: unknown) => localStorage.setItem(`block_rc_${key}`, JSON.stringify(value))
const saved = (key: string) => JSON.parse(localStorage.getItem(`block_rc_${key}`) ?? 'null')
const refreshButton = () => screen.getByRole('button', { name: 'Refresh workflows' })
const readinessLine = () => screen.getByTestId('remote-readiness')

function renderBlock(props = blockProps('rc')) {
  return { props, ...renderRemote(def().component, props) }
}

/** The page is shown again, so SWR reads the connection again. */
function focusPage() {
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
}

describe('Remote ComfyUI block', () => {
  let api: RemoteBackend

  beforeEach(() => {
    localStorage.clear()
    api = remoteBackend()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('takes every kind optionally and spawns no loader', () => {
    expect(def()).toMatchObject({ label: 'Remote ComfyUI', role: 'video' })
    expect(def().advanced).toBeUndefined()
    expect(def().inputs.map((p) => [p.name, p.kind, p.required])).toEqual([
      ['text', 'text', false], ['image', 'image', false], ['video', 'video', false], ['audio', 'audio', false],
    ])
    expect(def().outputs.map((p) => [p.name, p.kind])).toEqual([
      ['image', 'image'], ['video', 'video'], ['metadata', 'metadata'],
    ])
    expect(def().starterPrereqs).toBeUndefined()
    expect(def().suggestedUpstream).toContain('textToImage')
    // A character's files feed it like a loader's, as for the other generation blocks that take references.
    expect(def().suggestedUpstream).toContain('loadCharacter')
    expect(def().configKeys).toEqual(['workflow_id', 'prompt', 'use_upstream_prompt', 'settings', 'loras'])
  })

  it('connects with a pasted address, then finds workflows by itself and stores no URL', async () => {
    api.connection = NONE
    renderBlock()
    const field = await screen.findByLabelText('Pod address')
    expect(api.calls.some((c) => c.includes('/workflows'))).toBe(false)
    fireEvent.change(field, { target: { value: URL_TEXT } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await screen.findByLabelText('Workflow')
    expect(await screen.findByText('Connected')).toBeInTheDocument()
    openConnection()
    expect(await screen.findByText(CONFIGURED.label!)).toBeInTheDocument()
    expect(api.calls).toContain('GET /api/remote-comfyui/workflows')
    expect(JSON.stringify({ ...localStorage })).not.toContain('proxy.runpod.net')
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
    api.connection = { status: 'invalid', configured: false, label: null, key: null }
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
        <section aria-label="one"><WithHeader component={Component} props={props} /></section>
        <section aria-label="two"><WithHeader component={Component} props={blockProps('rc2')} /></section>
      </>
    )
    renderRemote(Both, props)
    const one = within(screen.getByRole('region', { name: 'one' }))
    const two = within(screen.getByRole('region', { name: 'two' }))
    await two.findByText('Connected')
    await one.findByText('Connected')
    openConnection(one as unknown as typeof screen)
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
    expect(await two.findByLabelText('Pod address')).toBeInTheDocument()
  })

  it('reads the workflows again when a new address is saved, also when its label is the same', async () => {
    renderBlock()
    await screen.findByLabelText('Workflow')
    api.workflows = []
    api.nextConnection = SAME_LABEL
    openConnection()
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    fireEvent.change(screen.getByLabelText('Pod address'), { target: { value: URL_TEXT } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(await screen.findByText(/No labelled workflows/)).toBeInTheDocument()
  })

  it('shows the chosen workflow: its controls, Ready, the note and the output hint', async () => {
    save('workflow_id', 'i2v')
    const { props } = renderBlock()
    expect(await screen.findByText('Ready')).toBeInTheDocument()
    expect(screen.getByLabelText(/^Aspect ratio:/)).toHaveTextContent('9:16')
    expect(screen.getByLabelText('Duration: 5 seconds')).toHaveTextContent('5 s')
    for (let i = 0; i < 20; i++) fireEvent.click(screen.getByRole('button', { name: 'Shorter' }))
    expect(screen.getByLabelText('Duration: 1 seconds')).toBeInTheDocument()
    for (let i = 0; i < 20; i++) fireEvent.click(screen.getByRole('button', { name: 'Longer' }))
    expect(screen.getByLabelText('Duration: 15 seconds')).toBeInTheDocument()
    expect(screen.getByLabelText('Seed: Random')).toHaveTextContent('Seed Random')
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
    const duration = screen.getByLabelText(/^Duration:/)
    const prompt = screen.getByLabelText('Prompt')
    fireEvent.click(screen.getByRole('button', { name: 'Longer' }))
    const list = held()
    api.holdList = list.promise
    const before = api.calls.length

    fireEvent.click(refreshButton())
    expect(screen.queryByText('Ready')).toBeNull()
    expect(screen.getByTestId('remote-readiness')).toHaveTextContent('Checking')
    expect(refreshButton()).toBeDisabled()
    expect(screen.getByLabelText('Workflow')).toHaveTextContent('Image to Video')
    // The same elements, so what the user is typing and their focus are kept.
    expect(screen.getByLabelText(/^Duration:/)).toBe(duration)
    expect(screen.getByLabelText('Prompt')).toBe(prompt)
    expect(screen.getByLabelText(/^Aspect ratio:/)).toBeInTheDocument()
    fireEvent.change(prompt, { target: { value: 'edited meanwhile' } })
    fireEvent.click(refreshButton())
    expect(api.calls.slice(before)).toEqual([LIST])

    await act(async () => list.release())
    expect(await screen.findByText('Ready')).toBeInTheDocument()
    expect(refreshButton()).toBeEnabled()
    expect(screen.getByLabelText('Prompt')).toBe(prompt)
    expect(prompt).toHaveValue('edited meanwhile')
    expect(duration).toHaveAccessibleName('Duration: 6 seconds')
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
    const duration = screen.getByLabelText(/^Duration:/)
    fireEvent.click(screen.getByRole('button', { name: 'Longer' }))
    api.listError = "Can't connect to ComfyUI."
    const before = api.calls.length
    fireEvent.click(refreshButton())

    expect(await screen.findAllByText("Can't connect to ComfyUI.")).toHaveLength(1)
    expect(screen.queryByText('Ready')).toBeNull()
    expect(screen.queryByTestId('remote-readiness')).toBeNull()
    expect(screen.getByLabelText('Workflow')).toHaveTextContent('Image to Video')
    expect(screen.getByLabelText('Prompt')).toBeInTheDocument()
    expect(screen.getByLabelText(/^Duration:/)).toBe(duration)
    expect(duration).toHaveAccessibleName('Duration: 6 seconds')
    expect(api.calls.slice(before)).toEqual([LIST])

    api.listError = null
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Ready')).toBeInTheDocument()
    expect(screen.queryByText("Can't connect to ComfyUI.")).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(screen.getByLabelText(/^Duration:/)).toBe(duration)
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
    expect(screen.queryByLabelText(/^Duration:/)).toBeNull()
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
    api.nextConnection = SAME_LABEL
    api.workflows = [UPSCALE]
    openConnection()
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    fireEvent.change(screen.getByLabelText('Pod address'), { target: { value: URL_TEXT } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(screen.queryByLabelText(/^Duration:/)).toBeNull())
    await act(async () => oldPod.release())
    expect(screen.queryByLabelText(/^Duration:/)).toBeNull()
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
    expect(screen.queryByLabelText(/^Duration:/)).toBeNull()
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

  it.each<[number | string, string, string, number]>([
    [0, '0 s', 'Longer', 1], [16, '16 s', 'Shorter', 15], ['1.5', '1.5 s', 'Longer', 6], ['', '? s', 'Shorter', 4],
  ])('keeps a saved duration of "%s", with its error, until a step gives a valid one', async (draft, text, step, next) => {
    save('workflow_id', 'i2v')
    save('settings', { i2v: { duration: draft } })
    renderBlock()
    const duration = await screen.findByLabelText(/^Duration:/)
    expect(duration).toHaveTextContent(text)
    expect(within(duration).getByTestId('chip-invalid')).toBeInTheDocument()
    expect(duration).toHaveAccessibleDescription('Duration must be a whole number from 1 to 15.')
    expect(saved('settings')).toEqual({ i2v: { duration: draft } })
    fireEvent.click(screen.getByRole('button', { name: step }))
    expect(within(duration).queryByTestId('chip-invalid')).toBeNull()
    expect(duration).not.toHaveAccessibleDescription()
    expect(saved('settings')).toEqual({ i2v: { duration: next } })
  })

  it('keeps a saved option the workflow no longer offers, with an error', async () => {
    save('workflow_id', 'i2v')
    save('settings', { i2v: { aspect_ratio: '4:3' } })
    renderBlock()
    const select = await screen.findByLabelText(/^Aspect ratio:/)
    expect(select).toHaveTextContent('4:3')
    expect(select).toBeInvalid()
    expect(select).toHaveAccessibleDescription('Aspect ratio must be one of the listed options.')
    expect(saved('settings')).toEqual({ i2v: { aspect_ratio: '4:3' } })
  })

  it('a fixed seed replaces the random one, with its limits checked', async () => {
    save('workflow_id', 'i2v')
    renderBlock()
    const chip = await screen.findByLabelText('Seed: Random')
    fireEvent.click(chip)
    const field = screen.getByLabelText('Seed')
    expect(field).toHaveValue(null)
    expect(screen.getByText('0–9007199254740991')).toBeInTheDocument()
    fireEvent.input(field, { target: { value: '9007199254740992' } })
    expect(field).toBeInvalid()
    expect(chip).toBeInvalid()
    expect(chip).toHaveAccessibleDescription('Seed must be a whole number from 0 to 9007199254740991.')
    expect(saved('settings')).toEqual({ i2v: { seed: '9007199254740992' } })
    fireEvent.input(field, { target: { value: '9007199254740991' } })
    expect(field).toBeValid()
    expect(chip).toHaveTextContent('Seed 9007199254740991')
    expect(saved('settings')).toEqual({ i2v: { seed: 9007199254740991 } })
    fireEvent.input(field, { target: { value: '' } })
    expect(chip).toHaveTextContent('Seed Random')
    expect(saved('settings')).toEqual({ i2v: { seed: null } })
  })

  it('a seed that is not a whole number stays an error, and is never sent rounded or as random', async () => {
    save('workflow_id', 'i2v')
    save('prompt', 'A fox')
    const { props } = renderBlock({ ...blockProps('rc'), inputs: { image: { kind: 'image-ref', local: '/outputs/a.png' } } })
    await screen.findByText('Ready')
    const chip = screen.getByLabelText('Seed: Random')
    fireEvent.click(chip)
    const field = screen.getByLabelText('Seed')
    const refused = async () => {
      expect(chip).toBeInvalid()
      expect(getRunBlockers('rc')).toEqual([expect.stringMatching(/Seed must be a whole number/)])
      await expect(latestExecute(props)(props.inputs, new AbortController().signal)).rejects.toThrow(/Seed must be a whole number/)
      expect(api.runs).toEqual([])
    }
    fireEvent.input(field, { target: { value: '1.5' } })
    expect(chip).toHaveTextContent('Seed 1.5')
    expect(saved('settings')).toEqual({ i2v: { seed: '1.5' } })
    await refused()

    // A browser gives "" for "-" too: only `badInput` tells it from an empty field.
    fireEvent.input(field, { target: { value: '' } })
    expect(chip).toHaveTextContent('Seed Random')
    Object.defineProperty(field, 'validity', { value: { badInput: true } })
    fireEvent.input(field)
    expect(saved('settings')).toEqual({ i2v: { seed: '' } })
    await refused()
  })

  it('shows, changes and sends a resolution, between the duration and the aspect ratio', async () => {
    save('workflow_id', 'i2v')
    save('prompt', 'A fox')
    const full = '9:16 (Portrait Widescreen)'
    const [ratio, ...others] = I2V.controls
    api.workflows = [{
      ...I2V, controls: [
        { ...ratio, options: ['1:1 (Square)', full], default: full } as typeof ratio,
        { name: 'resolution', type: 'select', label: 'Resolution', options: ['0.7 MP', '1 MP'], default: '0.7 MP' },
        ...others,
      ],
    }]
    const user = userEvent.setup()
    const { props } = renderBlock({ ...blockProps('rc'), inputs: { image: { kind: 'image-ref', local: '/outputs/a.png' } } })
    await screen.findByText('Ready')
    const toolbar = screen.getByRole('toolbar', { name: 'Settings' })
    expect([...toolbar.children].map((chip) => chip.getAttribute('aria-label'))).toEqual([
      'Duration: 5 seconds', 'Resolution: 0.7 MP', 'Aspect ratio: 9:16', 'Seed: Random',
    ])
    await user.click(screen.getByLabelText('Aspect ratio: 9:16'))
    expect(screen.getByRole('menuitemradio', { name: full })).toBeChecked()
    await user.keyboard('{Escape}')
    await user.click(screen.getByLabelText('Resolution: 0.7 MP'))
    await user.click(screen.getByRole('menuitemradio', { name: '1 MP' }))
    expect(screen.getByLabelText('Resolution: 1 MP')).toBeInTheDocument()

    const controller = new AbortController()
    let run!: Promise<unknown>
    act(() => { run = latestExecute(props)(props.inputs, controller.signal).catch(() => {}) })
    await waitFor(() => expect(api.runs).toHaveLength(1))
    expect(api.runs[0].settings).toEqual({ duration: 5, resolution: '1 MP', aspect_ratio: full, seed: null })
    controller.abort()
    await act(async () => { await run })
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

  it('shows Ready only to screen readers, and says in the header when the pod can\'t be reached', async () => {
    save('workflow_id', 'i2v')
    renderBlock()
    expect(await screen.findByText('Ready')).toHaveClass('sr-only')
    expect(screen.getByText('Connected')).toBeInTheDocument()
    cleanup()
    api.readiness = { status: 'cannot_connect', missing: [], message: 'The pod is off.' }
    renderBlock()
    expect(await screen.findByText("Can't connect")).toBeInTheDocument()
    expect(screen.getByText('The pod is off.')).not.toHaveClass('sr-only')
  })

  it('adds the image to the prompt by its name in the workflow, and only once it has a source', async () => {
    save('workflow_id', 'i2v')
    api.workflows = [{ ...I2V, inputs: I2V.inputs.map((i) => (i.kind === 'image' ? { ...i, mention: '<Picture 1>' } : i)) }]
    const { unmount } = renderBlock()
    expect(await screen.findByText('Needs an image from a block before this one.')).toBeInTheDocument()
    expect(screen.queryByTestId('reference-badges')).toBeNull()
    // Blockers are published from an effect, after the message renders.
    await waitFor(() => expect(getRunBlockers('rc')).toContain('needs an image from a block before it'))
    unmount()
    renderBlock({ ...blockProps('rc'), inputs: { image: { kind: 'image-ref', local: '/outputs/a.png' } } })
    fireEvent.click(await screen.findByRole('button', { name: 'Insert reference to Image 1' }))
    expect(screen.getByLabelText('Prompt')).toHaveValue('<Picture 1>')
  })

  it('says once, while connected, that the pod keeps charging', async () => {
    renderBlock()
    expect(await screen.findAllByText(/keeps charging until you stop it on RunPod/)).toHaveLength(1)
    openConnection()
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    await screen.findByLabelText('Pod address')
    expect(screen.queryByText(/keeps charging/)).toBeNull()
  })

  it('can check the pod again without reading the list again, as models finish downloading', async () => {
    save('workflow_id', 'i2v')
    api.readiness = { status: 'missing', missing: [{ kind: 'model', name: 'x', where: 'vae' }], message: null }
    renderBlock()
    await waitFor(() => expect(readinessLine()).toHaveTextContent('Missing: x (vae)'))
    api.readiness = { status: 'ready', missing: [], message: null }
    const check = held()
    api.hold.i2v = check.promise
    const before = api.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Check readiness again' }))
    expect(readinessLine()).toHaveTextContent('Checking')
    await act(async () => check.release())
    expect(await screen.findByText('Ready')).toBeInTheDocument()
    expect(api.calls.slice(before)).toEqual([CHECK])
  })
})

describe('Remote ComfyUI run blockers', () => {
  let api: RemoteBackend

  beforeEach(() => {
    localStorage.clear()
    api = remoteBackend()
    save('workflow_id', 'i2v')
    save('prompt', 'A fox')
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const withSources = () => {
    const props = blockProps('rc')
    props.hasUpstreamProducer = vi.fn((...args: unknown[]) => args[0] === 'image')
    return props
  }

  it('clears only once everything is ready, and never waits for a source to have run', async () => {
    const { unmount } = renderBlock(withSources())
    expect(getRunBlockers('rc')).toHaveLength(1)
    await screen.findByText('Ready')
    await waitFor(() => expect(getRunBlockers('rc')).toEqual([]))
    unmount()
    expect(getRunBlockers('rc')).toEqual([])
  })

  it.each<[string, () => void, RegExp]>([
    ['no connection', () => { api.connection = NONE }, /not connected to a pod/],
    ['an invalid connection', () => { api.connection = { ...NONE, status: 'invalid' } }, /needs its pod address again/],
    ['a list that fails', () => { api.listError = 'No.' }, /can't read the workflows/],
    ['missing models', () => { api.readiness = { status: 'missing', missing: [], message: null } }, /missing something/],
    ['a workflow that is gone', () => { api.workflows = [] }, /not on the connected pod/],
    ['an invalid setting', () => save('settings', { i2v: { duration: 16 } }), /Duration must be a whole number/],
    ['no prompt', () => save('prompt', ' '), /needs a prompt/],
  ])('stops the pipeline for %s, and execute sends nothing', async (_name, change, message) => {
    change()
    const { props } = renderBlock(withSources())
    await waitFor(() => expect(getRunBlockers('rc').join(' ')).toMatch(message))
    await expect(latestExecute(props)({}, new AbortController().signal)).rejects.toThrow()
    expect(api.runs).toEqual([])
  })

  it('stops the pipeline without a source for the image', async () => {
    renderBlock()
    await waitFor(() => expect(getRunBlockers('rc')).toEqual(['needs an image from a block before it']))
  })
})

describe('Remote ComfyUI pod and workflow changes', () => {
  let api: RemoteBackend

  beforeEach(() => {
    localStorage.clear()
    api = remoteBackend()
    save('workflow_id', 'i2v')
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it.each([
    ['the same label', SAME_LABEL],
    ['another label', { ...SAME_LABEL, label: 'RunPod …zzzz, port 8188' }],
  ])('a pod connected in another page (%s) replaces everything that was read', async (_name, connection) => {
    renderBlock()
    await screen.findByText('Ready')
    api.connection = connection
    api.workflows = [UPSCALE]
    api.readiness = { status: 'unavailable', missing: [], message: 'Not on this pod.' }
    const list = held()
    api.holdList = list.promise
    focusPage()
    await waitFor(() => expect(screen.queryByText('Ready')).toBeNull())
    expect(screen.queryByLabelText(/^Duration:/)).toBeNull()
    await act(async () => list.release())
    await waitFor(() => expect(screen.getByLabelText('Workflow')).toHaveTextContent('i2v (not available)'))
    expect(await screen.findByText('Not on this pod.')).toBeInTheDocument()
    openConnection()
    expect(screen.getByText(connection.label!)).toBeInTheDocument()
  })

  it('a connection that did not change keeps the fields as they are', async () => {
    renderBlock()
    await screen.findByText('Ready')
    const duration = screen.getByLabelText(/^Duration:/)
    const before = api.calls.length
    focusPage()
    await waitFor(() => expect(api.calls.slice(before)).toContain(CONNECTION))
    expect(screen.getByLabelText(/^Duration:/)).toBe(duration)
    expect(screen.getByText('Ready')).toBeInTheDocument()
    expect(api.calls.slice(before)).toEqual([CONNECTION])
  })

  it('a list from another pod is never shown: the connection is read again', async () => {
    api.answersFrom = 'pod-b'
    api.onCheck = () => { throw new Error('nothing to check') }
    const { props } = renderBlock()
    expect(await screen.findByText(/connected pod changed/i)).toBeInTheDocument()
    expect(screen.queryByLabelText(/^Duration:/)).toBeNull()
    expect(props.setOutputHint).not.toHaveBeenCalledWith('video')
    expect(api.count(CONNECTION)).toBe(2)
    expect(api.count(LIST)).toBe(1)
    // Once the connection says the same, everything loads.
    api.answersFrom = null
    api.onCheck = undefined
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Ready')).toBeInTheDocument()
  })

  it('a refreshed list from another pod moves the block to that pod', async () => {
    renderBlock()
    await screen.findByText('Ready')
    api.connection = SAME_LABEL
    api.workflows = [UPSCALE]
    api.readiness = { status: 'unavailable', missing: [], message: 'Not on this pod.' }
    fireEvent.click(refreshButton())
    await waitFor(() => expect(screen.getByLabelText('Workflow')).toHaveTextContent('i2v (not available)'))
    expect(await screen.findByText('Not on this pod.')).toBeInTheDocument()
    expect(screen.queryByText(/connected pod changed/i)).toBeNull()
  })

  it("a readiness answer from another pod is never shown as this pod's", async () => {
    api.readiness = { status: 'missing', missing: [{ kind: 'model', name: 'x', where: 'vae' }], message: null }
    renderBlock()
    await screen.findByText(/^Missing: x/)
    api.answersFrom = 'pod-b'
    fireEvent.click(screen.getByRole('button', { name: 'Check readiness again' }))
    expect(await screen.findByText(/connected pod changed/i)).toBeInTheDocument()
    expect(screen.queryByText(/^Missing: x/)).toBeNull()
    expect(api.count(CONNECTION)).toBe(2)
  })

  it('a workflow that changed on the pod refreshes the list once, then checks again', async () => {
    const changed = { ...I2V, digest: 'i2v-2', controls: I2V.controls.filter((c) => c.name !== 'duration') }
    api.checkedDigest = 'i2v-2'
    const firstCheck = held()
    api.hold.i2v = firstCheck.promise
    renderBlock()
    await screen.findByLabelText(/^Duration:/)
    api.workflows = [changed, UPSCALE]
    const list = held()
    api.holdList = list.promise
    await act(async () => firstCheck.release())
    await waitFor(() => expect(api.count(LIST)).toBe(2))
    expect(readinessLine()).toHaveTextContent('Checking')
    expect(screen.queryByText('Ready')).toBeNull()
    await act(async () => list.release())
    expect(await screen.findByText('Ready')).toBeInTheDocument()
    expect(screen.queryByLabelText(/^Duration:/)).toBeNull()
    expect([api.count(LIST), api.count(CHECK)]).toEqual([2, 2])
  })

  it('a workflow that appears on the pod after the list was read is found the same way', async () => {
    api.workflows = [UPSCALE]
    api.checkedDigest = 'i2v-1'
    api.onCheck = () => { api.workflows = [I2V, UPSCALE] }
    renderBlock()
    expect(await screen.findByText('Ready')).toBeInTheDocument()
    expect(screen.getByLabelText(/^Duration:/)).toBeInTheDocument()
    expect([api.count(LIST), api.count(CHECK)]).toEqual([2, 2])
  })

  it('a workflow that keeps changing shows one error and does not loop; Try again can settle it', async () => {
    api.checkedDigest = 'never-listed'
    renderBlock()
    expect(await screen.findAllByText(/keeps changing on the pod/)).toHaveLength(1)
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect([api.count(LIST), api.count(CHECK)]).toEqual([2, 2])
    expect(screen.queryByText('Ready')).toBeNull()
    expect(getRunBlockers('rc')).not.toEqual([])
    api.checkedDigest = undefined
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Ready')).toBeInTheDocument()
    expect(api.count(LIST)).toBe(2)
  })

  it.each([[[I2V]], [[]]])('an incomplete first list shows what was found and one error, never an empty pod', async (workflows) => {
    api.incomplete = true
    api.workflows = workflows
    renderBlock()
    expect(await screen.findAllByText(/Not every workflow on the pod could be read/)).toHaveLength(1)
    expect(screen.queryByText(/No labelled workflows/)).toBeNull()
    expect(screen.queryByText(/not available/)).toBeNull()
    expect(screen.queryByText('Ready')).toBeNull()
    expect(screen.queryAllByLabelText(/^Duration:/)).toHaveLength(workflows.length)
    expect(api.count(CHECK)).toBe(0)
    expect(getRunBlockers('rc')).toEqual(["can't read every workflow on the pod"])
    api.incomplete = false
    api.workflows = [I2V]
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Ready')).toBeInTheDocument()
    expect(screen.queryByText(/Not every workflow/)).toBeNull()
  })

  it('an incomplete first list that nothing was chosen from is not an empty pod either', async () => {
    localStorage.clear()
    api.incomplete = true
    api.workflows = []
    renderBlock()
    expect(await screen.findByText(/Not every workflow on the pod could be read/)).toBeInTheDocument()
    expect(screen.queryByText(/No labelled workflows/)).toBeNull()
  })

  it('an incomplete refresh keeps the list on screen, with one error and no old Ready', async () => {
    renderBlock()
    await screen.findByText('Ready')
    const duration = screen.getByLabelText(/^Duration:/)
    api.incomplete = true
    api.workflows = []
    fireEvent.click(refreshButton())
    expect(await screen.findAllByText(/Not every workflow on the pod could be read/)).toHaveLength(1)
    expect(screen.getByLabelText('Workflow')).toHaveTextContent('Image to Video')
    expect(screen.getByLabelText(/^Duration:/)).toBe(duration)
    expect(screen.queryByText('Ready')).toBeNull()
    expect(screen.queryByTestId('remote-readiness')).toBeNull()
    // Still incomplete: still one error.
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(api.count(LIST)).toBe(3))
    expect(await screen.findAllByText(/Not every workflow on the pod could be read/)).toHaveLength(1)
    api.incomplete = false
    api.workflows = [I2V]
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Ready')).toBeInTheDocument()
  })
})
