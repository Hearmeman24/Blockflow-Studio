/**
 * The LoRA rows of the Remote ComfyUI block, and the check it makes when Run
 * is clicked (`useRunPreflight`), which shares their field errors.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@/components/pipeline/custom_blocks/_register'
import { abortAllActivePolls } from '@/lib/pipeline/job-poller'
import { getBlockDef } from '@/lib/pipeline/registry'
import { getRunBlockers } from '@/lib/pipeline/run-blockers'
import { getRunPreflight } from '@/lib/pipeline/run-preflight'
import { blockProps, latestExecute } from '@/test-utils/byok-harness'
import {
  CHECK, DONE, I2V, LIST, LORAS, NONE, SAME_LABEL, UPSCALE, WITH_LORAS, fakeEvents, held, json, remoteBackend, renderRemote,
  type RemoteBackend,
} from '@/test-utils/remote-comfyui-harness'

const [ALICE_10, ALICE_20, FILM, GRAIN] = LORAS
const IMAGE = { kind: 'image-ref', local: '/outputs/a.png' }
const save = (key: string, value: unknown) => sessionStorage.setItem(`block_rc_${key}`, JSON.stringify(value))
const saved = (key: string) => JSON.parse(sessionStorage.getItem(`block_rc_${key}`) ?? 'null')
const savedLoras = (...rows: Array<[string, number | string]>) => (
  save('loras', { i2v: rows.map(([name, strength]) => ({ name, strength })) })
)

let api: RemoteBackend

beforeEach(() => {
  sessionStorage.clear()
  api = remoteBackend()
  fakeEvents()
  api.workflows = [WITH_LORAS, UPSCALE]
  save('workflow_id', 'i2v')
  save('prompt', 'A fox')
})

afterEach(() => {
  cleanup()
  abortAllActivePolls()
  vi.unstubAllGlobals()
})

function renderBlock() {
  const props = blockProps('rc')
  props.hasUpstreamProducer = vi.fn((...args: unknown[]) => args[0] === 'image')
  return { props, user: userEvent.setup(), ...renderRemote(getBlockDef('remoteComfyui')!.component, props) }
}

async function renderReady() {
  const view = renderBlock()
  await screen.findByText('Ready')
  return view
}

const section = () => screen.getByRole('group', { name: 'LoRAs' })
const rows = () => within(section()).queryAllByRole('listitem')
const row = (index: number) => within(rows()[index])
const nameOf = (index: number) => row(index).getByRole('button', { name: /^LoRA \d+:/ })
const strengthOf = (index: number) => row(index).getByRole('spinbutton')
const addButton = () => screen.getByRole('button', { name: 'Add LoRA' })
const refreshLoras = () => screen.getByRole('button', { name: 'Refresh LoRAs' })
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } })
const blockers = () => getRunBlockers('rc').join(' ')

describe('adding and changing LoRAs', () => {
  it('shows the section only for a workflow that takes LoRAs', async () => {
    api.workflows = [I2V]
    await renderReady()
    expect(screen.queryByRole('group', { name: 'LoRAs' })).toBeNull()
  })

  it('adds one with a click and a search, at the default strength, and focus goes to the search', async () => {
    const { user } = await renderReady()
    expect(rows()).toHaveLength(0)
    await user.click(addButton())
    const search = screen.getByRole('combobox', { name: 'Search LoRAs' })
    expect(search).toHaveFocus()
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(LORAS)
    await user.type(search, '0020 alice')
    expect(screen.getAllByRole('option')).toHaveLength(1)
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('combobox', { name: 'Search LoRAs' })).toBeNull()
    expect(nameOf(0)).toHaveAccessibleName(`LoRA 1: ${ALICE_20}`)
    expect(strengthOf(0)).toHaveDisplayValue('1')
    expect(saved('loras')).toEqual({ i2v: [{ name: ALICE_20, strength: 1 }] })
    expect(getRunBlockers('rc')).toEqual([])
  })

  it('moves through the results with the arrow keys, past a LoRA that is already in the list', async () => {
    savedLoras([ALICE_20, 1])
    const { user } = await renderReady()
    await user.click(addButton())
    const search = screen.getByRole('combobox', { name: 'Search LoRAs' })
    const active = () => document.getElementById(search.getAttribute('aria-activedescendant') ?? '')
    expect(active()).toHaveTextContent(ALICE_10)
    await user.keyboard('{ArrowDown}')
    expect(active()).toHaveTextContent(FILM)
    await user.keyboard('{ArrowUp}{ArrowDown}{ArrowDown}{ArrowDown}{Enter}')
    expect(nameOf(1)).toHaveAccessibleName(`LoRA 2: ${GRAIN}`)
  })

  it('a name cannot be picked twice', async () => {
    savedLoras([FILM, 1])
    const { user } = await renderReady()
    await user.click(addButton())
    const taken = screen.getByRole('option', { name: new RegExp(FILM) })
    expect(taken).toHaveAttribute('aria-disabled', 'true')
    expect(taken).toHaveTextContent('Already added')
    await user.click(taken)
    expect(rows()).toHaveLength(1)
    await user.type(screen.getByRole('combobox', { name: 'Search LoRAs' }), 'film{Enter}')
    expect(rows()).toHaveLength(1)
  })

  it('says when nothing matches, and Escape closes the search and changes nothing', async () => {
    const { user } = await renderReady()
    await user.click(addButton())
    await user.type(screen.getByRole('combobox', { name: 'Search LoRAs' }), 'zzz{Enter}')
    expect(screen.getByText('No LoRA matches.')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('combobox', { name: 'Search LoRAs' })).toBeNull()
    expect(rows()).toHaveLength(0)
  })

  it('a row can be given another name, keeping its strength and place', async () => {
    savedLoras([FILM, 0.5], [GRAIN, 1])
    const { user } = await renderReady()
    await user.click(nameOf(0))
    await user.click(screen.getByRole('option', { name: ALICE_10 }))
    expect(saved('loras')).toEqual({ i2v: [{ name: ALICE_10, strength: 0.5 }, { name: GRAIN, strength: 1 }] })
  })

  it('removes the right row, also between rows, and keeps what is typed in the others', async () => {
    savedLoras([ALICE_10, 1], [FILM, 0.5], [GRAIN, 1])
    const { user } = await renderReady()
    type(strengthOf(2), '-')
    const last = strengthOf(2)
    await user.click(row(1).getByRole('button', { name: `Remove ${FILM}` }))
    expect(rows()).toHaveLength(2)
    expect(strengthOf(1)).toBe(last) // the same row, not another one given its values
    expect(last).toHaveDisplayValue('-')
    expect(saved('loras')).toEqual({ i2v: [{ name: ALICE_10, strength: 1 }, { name: GRAIN, strength: '-' }] })
  })

  it('stops at the maximum with a reason, and can add again after a removal', async () => {
    savedLoras([ALICE_10, 1], [FILM, 1], [GRAIN, 1])
    const { user } = await renderReady()
    expect(addButton()).toBeDisabled()
    expect(addButton()).toHaveAccessibleDescription('This workflow takes at most 3 LoRAs.')
    await user.click(row(0).getByRole('button', { name: `Remove ${ALICE_10}` }))
    expect(addButton()).toBeEnabled()
  })

  it('keeps the LoRAs of each workflow apart', async () => {
    save('loras', { i2v: [{ name: FILM, strength: 1 }], other: [{ name: 'kept', strength: '-' }] })
    const { user } = await renderReady()
    await user.click(row(0).getByRole('button', { name: `Remove ${FILM}` }))
    expect(saved('loras')).toEqual({ i2v: [], other: [{ name: 'kept', strength: '-' }] })
  })

  it('shows the end of a long name, and all of it in the tooltip and to a screen reader', async () => {
    const long = `${'a_long_folder/'.repeat(6)}character_epoch_0020.safetensors`
    api.loras = [long]
    savedLoras([long, 1])
    const { user } = await renderReady()
    const name = nameOf(0)
    expect(name).toHaveAccessibleName(`LoRA 1: ${long}`)
    expect(name.querySelector('.truncate')?.textContent).not.toContain('0020')
    expect(name).toHaveTextContent('0020.safetensors')
    await user.hover(name)
    expect(await screen.findByRole('tooltip')).toHaveTextContent(long)
    await user.unhover(name)
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
    addButton().focus()
    await user.keyboard('{Shift>}{Tab}{Tab}{Tab}{/Shift}')
    expect(name).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent(long)
  })
})

describe('strength', () => {
  it.each(['', '-', '.', 'abc', '2.01', '-2.01', '1e1'])('keeps "%s" as typed, with the error next to it, and blocks the run', async (text) => {
    savedLoras([FILM, 1])
    await renderReady()
    const strength = strengthOf(0)
    expect(strength).toHaveAttribute('aria-valuemin', '-2')
    expect(strength).toHaveAttribute('aria-valuemax', '2')
    type(strength, text)
    expect(strength).toHaveDisplayValue(text)
    expect(strength).toBeInvalid()
    expect(strength).toHaveAccessibleDescription('Strength must be a number from -2 to 2.')
    expect(blockers()).toMatch(/LoRA to fix: Strength must be/)
    type(strength, '-0.5')
    expect(strength).toBeValid()
    expect(getRunBlockers('rc')).toEqual([])
    expect(saved('loras')).toEqual({ i2v: [{ name: FILM, strength: -0.5 }] })
  })

  it('steps with the arrow keys and stops at the limits', async () => {
    savedLoras([FILM, 1.95])
    const { user } = await renderReady()
    await user.click(strengthOf(0))
    await user.keyboard('{ArrowUp}{ArrowUp}')
    expect(strengthOf(0)).toHaveDisplayValue('2')
    await user.keyboard('{ArrowDown}')
    expect(strengthOf(0)).toHaveDisplayValue('1.95')
  })
})

describe('what the pod has', () => {
  it('a saved LoRA the pod does not have stays, as not available, and blocks the run', async () => {
    savedLoras(['gone/old.safetensors', 0.5])
    const { user } = await renderReady()
    expect(nameOf(0)).toHaveAccessibleName('LoRA 1: gone/old.safetensors (not available)')
    expect(nameOf(0)).toHaveAccessibleDescription(/not on the pod/)
    expect(blockers()).toMatch(/LoRA to fix: This LoRA is not on the pod/)
    expect(saved('loras')).toEqual({ i2v: [{ name: 'gone/old.safetensors', strength: 0.5 }] })
    await user.click(nameOf(0))
    await user.click(screen.getByRole('option', { name: FILM }))
    expect(getRunBlockers('rc')).toEqual([])
  })

  it('rows stay, and are not called unavailable, until the names are known', async () => {
    const check = held()
    api.hold.i2v = check.promise
    savedLoras(['gone.safetensors', 1])
    renderBlock()
    await waitFor(() => expect(rows()).toHaveLength(1))
    expect(nameOf(0)).toHaveAccessibleName('LoRA 1: gone.safetensors')
    expect(addButton()).toBeDisabled()
    expect(addButton()).toHaveAccessibleDescription('Waiting for the LoRAs on the pod.')
    await act(async () => check.release())
    await waitFor(() => expect(nameOf(0)).toHaveAccessibleName(/not available/))
  })

  it('a check that could not read the names calls nothing unavailable', async () => {
    api.loras = null
    savedLoras(['gone.safetensors', 1])
    await renderReady()
    expect(nameOf(0)).toHaveAccessibleName('LoRA 1: gone.safetensors')
    expect(getRunBlockers('rc')).toEqual([])
    expect(screen.queryByText(/No LoRAs on this pod/)).toBeNull()
  })

  it('says in one line that the pod has none, instead of Add, and can still refresh', async () => {
    api.loras = []
    await renderReady()
    expect(screen.getAllByText('No LoRAs on this pod.')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Add LoRA' })).toBeNull()
    api.loras = [FILM]
    fireEvent.click(refreshLoras())
    expect(await screen.findByRole('button', { name: 'Add LoRA' })).toBeEnabled()
    expect(screen.queryByText('No LoRAs on this pod.')).toBeNull()
  })

  it('with more LoRAs than are listed, a name that is not shown does not block the run', async () => {
    api.lorasTruncated = true
    savedLoras(['zz/later.safetensors', 1])
    const { user } = await renderReady()
    expect(nameOf(0)).toHaveAccessibleName('LoRA 1: zz/later.safetensors (not in the first 2000)')
    expect(getRunBlockers('rc')).toEqual([])
    await user.click(addButton())
    expect(screen.getByText(/Only the first 2000 LoRAs are listed/)).toBeInTheDocument()
  })

  it('lists a large pod in parts, and a search reaches all of it', async () => {
    api.loras = Array.from({ length: 2000 }, (_, i) => `lora_${String(i).padStart(4, '0')}.safetensors`)
    const { user } = await renderReady()
    await user.click(addButton())
    expect(screen.getAllByRole('option').length).toBeLessThanOrEqual(100)
    expect(screen.getByText(/of 2000\. Type to find others/)).toBeInTheDocument()
    await user.type(screen.getByRole('combobox', { name: 'Search LoRAs' }), '1999{Enter}')
    expect(nameOf(0)).toHaveAccessibleName('LoRA 1: lora_1999.safetensors')
  })

  it('a saved repeat and too many saved rows are errors, and nothing is dropped', async () => {
    savedLoras([FILM, 1], [FILM, 0.5], [GRAIN, 1], [ALICE_10, 1])
    await renderReady()
    expect(rows()).toHaveLength(4)
    expect(nameOf(0)).not.toHaveAccessibleDescription(/already/)
    expect(nameOf(1)).toHaveAccessibleDescription(/already in the list/)
    expect(screen.getByText(/takes at most 3 LoRAs\. Remove some/)).toBeInTheDocument()
    expect(blockers()).toMatch(/already in the list/)
  })

  it('names from one pod are never used for another', async () => {
    savedLoras([FILM, 1])
    await renderReady()
    const check = held()
    api.hold.i2v = check.promise
    api.connection = SAME_LABEL
    api.loras = []
    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(api.count(LIST)).toBe(2))
    await waitFor(() => expect(addButton()).toBeDisabled())
    expect(nameOf(0)).toHaveAccessibleName(`LoRA 1: ${FILM}`)
    await act(async () => check.release())
    await waitFor(() => expect(nameOf(0)).toHaveAccessibleName(/not available/))
  })
})

describe('Refresh LoRAs', () => {
  it('asks only for readiness, keeps rows and drafts, and offers the new names', async () => {
    savedLoras([FILM, 1])
    const { user } = await renderReady()
    type(strengthOf(0), '0.')
    const strength = strengthOf(0)
    api.loras = [...LORAS, 'just_added.safetensors']
    const check = held()
    api.hold.i2v = check.promise
    const before = api.calls.length
    fireEvent.click(refreshLoras())
    expect(refreshLoras()).toBeDisabled()
    expect(screen.getByTestId('remote-readiness')).toHaveTextContent('Checking')
    expect(screen.queryByText('Ready')).toBeNull()
    expect(strengthOf(0)).toBe(strength)
    expect(addButton()).toBeEnabled() // the names that are known can still be chosen
    await act(async () => check.release())
    expect(await screen.findByText('Ready')).toBeInTheDocument()
    expect(refreshLoras()).toBeEnabled()
    expect(strength).toHaveDisplayValue('0.')
    expect(api.calls.slice(before)).toEqual([CHECK])
    await user.click(addButton())
    expect(screen.getByRole('option', { name: 'just_added.safetensors' })).toBeInTheDocument()
  })

  it('a failure keeps the rows and the last names, with one error and no old Ready', async () => {
    savedLoras([FILM, 1])
    const { user } = await renderReady()
    api.checkError = 'It did not answer.'
    fireEvent.click(refreshLoras())
    expect(await screen.findAllByText('It did not answer.')).toHaveLength(1)
    expect(screen.queryByText('Ready')).toBeNull()
    expect(nameOf(0)).toHaveAccessibleName(`LoRA 1: ${FILM}`)
    expect(refreshLoras()).toBeEnabled()
    await user.click(addButton())
    expect(screen.getByRole('option', { name: GRAIN })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    api.checkError = null
    fireEvent.click(refreshLoras())
    expect(await screen.findByText('Ready')).toBeInTheDocument()
  })

  it('is not stuck as busy when the workflow list could not be read again: it reads that first', async () => {
    await renderReady()
    api.listError = 'It did not answer.'
    fireEvent.click(screen.getByRole('button', { name: 'Refresh workflows' }))
    expect(await screen.findByText('It did not answer.')).toBeInTheDocument()
    expect(refreshLoras()).toBeEnabled()
    api.listError = null
    api.loras = ['just_added.safetensors']
    fireEvent.click(refreshLoras())
    expect(await screen.findByText('Ready')).toBeInTheDocument()
    fireEvent.click(addButton())
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['just_added.safetensors'])
  })

  it('the workflow refresh finds new LoRAs too', async () => {
    const { user } = await renderReady()
    api.loras = ['just_added.safetensors']
    fireEvent.click(screen.getByRole('button', { name: 'Refresh workflows' }))
    await waitFor(() => expect(api.count(CHECK)).toBe(2))
    await screen.findByText('Ready')
    await user.click(addButton())
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['just_added.safetensors'])
  })
})

// ---- sending them, and the check on Run ----

const issue = (field: string, message: string) => ({ field, message, code: 'x', severity: 'error' })
const refusal = (...issues: ReturnType<typeof issue>[]) => json({
  ok: false, kind: 'validation', error: issues.map((i) => i.message).join(' '), issues,
}, 422)

/** What clicking Run does for this block. */
async function check(signal = new AbortController().signal) {
  let messages: string[] = []
  await act(async () => { messages = await getRunPreflight('rc')!(signal) })
  return messages
}

async function execute(props: ReturnType<typeof blockProps>) {
  let error: Error | null = null
  await act(async () => {
    await latestExecute(props)({ image: IMAGE }, new AbortController().signal).catch((err: Error) => { error = err })
  })
  return error as Error | null
}

describe('a run with LoRAs', () => {
  it('sends them in the order shown, and the run keeps them', async () => {
    savedLoras([GRAIN, '0.50'], [FILM, -1])
    const { props } = await renderReady()
    api.onRun = (body) => json({ ok: true, job: api.accept(body, DONE) })
    expect(await execute(props)).toBeNull()
    const sent = [{ name: GRAIN, strength: 0.5 }, { name: FILM, strength: -1 }]
    expect(api.runs[0].loras).toEqual(sent)
    expect(api.runs[0]).not.toHaveProperty('pending_inputs')
    expect(props.setOutput).toHaveBeenCalledWith('metadata', expect.objectContaining({ loras: sent }))
  })

  it("still shows submit's own errors at the right row: submit checks everything again", async () => {
    savedLoras([GRAIN, 1], [FILM, 1])
    const { props } = await renderReady()
    expect(await check()).toEqual([])
    api.onRun = () => refusal(issue('loras.1.name', 'Not there any more.'))
    const error = await execute(props)
    expect(error?.message).not.toContain('Not there')
    expect(screen.getAllByText('Not there any more.')).toHaveLength(1)
    expect(nameOf(1)).toHaveAccessibleDescription('Not there any more.')
    expect(nameOf(0)).not.toHaveAccessibleDescription(/Not there/)
  })

  it("a removed row takes its error with it, and no other row gets it", async () => {
    savedLoras([GRAIN, 1], [FILM, 1], [ALICE_10, 1])
    const { props, user } = await renderReady()
    api.onRun = () => refusal(issue('loras.1.name', 'About film.'), issue('loras.2.strength', 'About alice.'))
    await execute(props)
    await user.click(row(0).getByRole('button', { name: `Remove ${GRAIN}` }))
    expect(nameOf(0)).toHaveAccessibleDescription('About film.')
    expect(strengthOf(1)).toHaveAccessibleDescription('About alice.')
    await user.click(row(0).getByRole('button', { name: `Remove ${FILM}` }))
    expect(screen.queryByText('About film.')).toBeNull()
    expect(strengthOf(0)).toHaveAccessibleDescription('About alice.')
  })

  it("changing a row clears its old error for good, and only its own", async () => {
    savedLoras([GRAIN, 1], [FILM, 1])
    const { props } = await renderReady()
    api.onRun = () => refusal(issue('loras.0.name', 'About grain.'), issue('loras.1.name', 'About film.'), issue('loras', 'About all.'))
    await execute(props)
    expect(screen.getAllByText('About all.')).toHaveLength(1)
    type(strengthOf(0), '0.5')
    expect(screen.queryByText('About grain.')).toBeNull()
    expect(screen.queryByText('About all.')).toBeNull()
    expect(screen.getByText('About film.')).toBeInTheDocument()
    type(strengthOf(0), '1')
    expect(screen.queryByText('About grain.')).toBeNull()
  })
})

describe('the check when Run is clicked', () => {
  it('sends the current values, and what comes from an earlier block only by name', async () => {
    savedLoras([FILM, 1])
    await renderReady()
    for (let i = 0; i < 4; i++) fireEvent.click(screen.getByRole('button', { name: 'Longer' }))
    type(strengthOf(0), '0.25')
    type(screen.getByLabelText('Prompt'), 'A red fox')
    expect(await check()).toEqual([])
    expect(api.checks).toEqual([{
      workflow_id: 'i2v', pod: 'pod-a', digest: 'i2v-1', inputs: { prompt: 'A red fox' },
      settings: { aspect_ratio: '9:16', duration: 9, seed: null }, loras: [{ name: FILM, strength: 0.25 }],
      pending_inputs: ['image'],
    }])
    expect(api.runs).toEqual([])
  })

  it('an upstream prompt is pending, with no value', async () => {
    const props = blockProps('rc')
    props.hasUpstreamProducer = vi.fn(() => true)
    renderRemote(getBlockDef('remoteComfyui')!.component, props)
    await screen.findByText('Ready')
    await check()
    expect(api.checks[0]).toMatchObject({ inputs: {}, pending_inputs: ['prompt', 'image'] })
  })

  it('returns the messages, shows each next to its field or row, and clears them when the next check passes', async () => {
    savedLoras([GRAIN, 1], [FILM, 1])
    await renderReady()
    api.onValidate = () => refusal(issue('settings.duration', 'Too long.'), issue('loras.1.strength', 'Too strong.'))
    expect((await check()).join(' ')).toMatch(/Too long.*Too strong/)
    expect(screen.getByLabelText(/^Duration:/)).toHaveAccessibleDescription('Too long.')
    expect(strengthOf(1)).toHaveAccessibleDescription('Too strong.')
    for (const text of ['Too long.', 'Too strong.']) expect(screen.getAllByText(text)).toHaveLength(1)
    api.onValidate = undefined
    expect(await check()).toEqual([])
    expect(screen.queryByText('Too long.')).toBeNull()
  })

  it('updates the readiness line, and the LoRA names, with what it found', async () => {
    savedLoras([FILM, 1])
    await renderReady()
    api.onValidate = (body) => json({
      ok: false, kind: 'not_ready', error: 'Something is missing.', issues: [],
      readiness: {
        workflow_id: 'i2v', pod: body.pod, digest: body.digest, status: 'missing', message: null,
        missing: [{ kind: 'model', name: 'x', where: 'vae' }], loras: [GRAIN], loras_truncated: false,
      },
    }, 409)
    expect((await check()).join(' ')).toContain('Something is missing')
    expect(screen.getByTestId('remote-readiness')).toHaveTextContent('Missing: x (vae)')
    expect(nameOf(0)).toHaveAccessibleName(/not available/)
    cleanup()

    await renderReady()
    api.loras = [FILM, 'found_by_the_check.safetensors']
    api.onValidate = undefined
    expect(await check()).toEqual([])
    fireEvent.click(addButton())
    expect(screen.getByRole('option', { name: 'found_by_the_check.safetensors' })).toBeInTheDocument()
  })

  it('"changed" is shown with Refresh', async () => {
    await renderReady()
    api.onValidate = () => json({ ok: false, kind: 'changed', error: 'It changed.', issues: [] }, 409)
    expect((await check()).join(' ')).toContain('It changed')
    expect(screen.getAllByText('It changed.')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument()
  })

  it('an abort is not an error, and shows nothing', async () => {
    await renderReady()
    api.onValidate = (_body, signal) => new Promise((_resolve, reject) => {
      signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    })
    const controller = new AbortController()
    let result!: Promise<unknown>
    act(() => { result = getRunPreflight('rc')!(controller.signal).catch((err: unknown) => err) })
    await waitFor(() => expect(api.checks).toHaveLength(1))
    controller.abort()
    await act(async () => { expect(await result).toMatchObject({ name: 'AbortError' }) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('Ready')).toBeInTheDocument()
  })

  it('an answer that comes after a cancel is dropped, also when it ignores the signal', async () => {
    savedLoras([FILM, 1])
    await renderReady()
    const answer = held()
    api.onValidate = async () => {
      await answer.promise
      return refusal(issue('loras.0.name', 'Too late.'))
    }
    const controller = new AbortController()
    let result!: Promise<unknown>
    act(() => { result = getRunPreflight('rc')!(controller.signal).catch((err: unknown) => err) })
    await waitFor(() => expect(api.checks).toHaveLength(1))
    controller.abort()
    answer.release()
    await act(async () => { await result })
    expect(screen.queryByText('Too late.')).toBeNull()
  })

  it('an answer about values that have changed since is not shown next to the new ones', async () => {
    savedLoras([GRAIN, 1], [FILM, 1])
    const { user } = await renderReady()
    const answer = held()
    api.onValidate = async () => {
      await answer.promise
      return refusal(
        issue('settings.duration', 'Old duration.'), issue('inputs.prompt', 'Old prompt.'),
        issue('loras.0.name', 'Old grain.'), issue('loras.1.strength', 'Old film.'), issue('settings.aspect_ratio', 'Unchanged.'),
      )
    }
    let result!: Promise<string[]>
    act(() => { result = getRunPreflight('rc')!(new AbortController().signal) })
    await waitFor(() => expect(api.checks).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: 'Longer' }))
    type(screen.getByLabelText('Prompt'), 'New words')
    type(strengthOf(1), '0.5')
    await user.click(row(0).getByRole('button', { name: `Remove ${GRAIN}` }))
    answer.release()
    await act(async () => { await result })
    for (const text of ['Old duration.', 'Old prompt.', 'Old grain.', 'Old film.']) expect(screen.queryByText(text)).toBeNull()
    expect(screen.getByText('Unchanged.')).toBeInTheDocument()
  })

  it('a passed check from before a refresh does not bring back an old Ready', async () => {
    await renderReady()
    const answer = held()
    api.onValidate = async (body) => {
      await answer.promise
      return json({ ok: true, readiness: {
        workflow_id: 'i2v', pod: body.pod, digest: body.digest, status: 'ready', missing: [], message: null,
        loras: LORAS, loras_truncated: false,
      } })
    }
    let result!: Promise<string[]>
    act(() => { result = getRunPreflight('rc')!(new AbortController().signal) })
    await waitFor(() => expect(api.checks).toHaveLength(1))
    api.readiness = { status: 'cannot_connect', missing: [], message: "Can't connect." }
    fireEvent.click(refreshLoras())
    expect(await screen.findByText("Can't connect.")).toBeInTheDocument()
    answer.release()
    await act(async () => { await result })
    expect(screen.queryByText('Ready')).toBeNull()
  })

  it('changes nothing that is saved, whatever it answers', async () => {
    savedLoras([FILM, 1])
    await renderReady()
    const before = JSON.stringify({ ...sessionStorage })
    const answers = [
      () => refusal(issue('settings.duration', 'Too long.'), issue('loras.0.name', 'Gone.')),
      () => json({ ok: false, kind: 'changed', error: 'It changed.', issues: [] }, 409),
      () => json({ ok: false, kind: 'not_ready', error: 'Missing.', issues: [], readiness: {
        workflow_id: 'i2v', pod: 'pod-a', digest: 'i2v-1', status: 'missing', missing: [], message: null,
        loras: [], loras_truncated: false,
      } }, 409),
    ]
    for (const answer of answers) {
      api.onValidate = answer
      expect(await check()).not.toEqual([])
      expect(JSON.stringify({ ...sessionStorage })).toBe(before)
    }
  })

  it('returns every problem itself, worded to follow the name of the block', async () => {
    savedLoras([FILM, 1])
    await renderReady()
    api.onValidate = () => refusal(
      issue('settings.duration', 'Too long.'), issue('loras.0.name', 'LoRA 1 is gone.'), issue('inputs.prompt', 'Write a prompt.'),
      issue('pending_inputs', 'No such input.'),
    )
    expect(await check()).toEqual([
      'has a setting to fix: Too long', 'has a LoRA to fix: LoRA 1 is gone', "can't run: Write a prompt", "can't run: No such input",
    ])
  })

  it('stays registered while it runs, also when the list is read again or the pod changes', async () => {
    await renderReady()
    const answer = held()
    api.onValidate = async () => {
      await answer.promise
      return json({ ok: false, kind: 'changed', error: 'It changed.', issues: [] }, 409)
    }
    let result!: Promise<string[]>
    act(() => { result = getRunPreflight('rc')!(new AbortController().signal) })
    await waitFor(() => expect(api.checks).toHaveLength(1))
    api.workflows = []
    fireEvent.click(screen.getByRole('button', { name: 'Refresh workflows' }))
    expect(getRunPreflight('rc')).toBeDefined()
    await waitFor(() => expect(api.count(LIST)).toBe(2))
    expect(getRunPreflight('rc')).toBeDefined()
    api.connection = SAME_LABEL
    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(api.count(LIST)).toBe(3))
    expect(getRunPreflight('rc')).toBeDefined()
    answer.release()
    await act(async () => { expect(await result).not.toEqual([]) })
  })

  it('gives up after 60 seconds with a clear message', async () => {
    await renderReady()
    vi.useFakeTimers()
    try {
      api.onValidate = (_body, signal) => new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      })
      let result: string[] | null = null
      await act(async () => {
        void getRunPreflight('rc')!(new AbortController().signal).then((messages) => { result = messages })
        await vi.advanceTimersByTimeAsync(59_000)
      })
      expect(result).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      expect(result).toEqual([expect.stringMatching(/^can't run: The check took too long/)])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a block that is not connected, or was removed, has no check: its blocker already stops the run', async () => {
    const { unmount } = await renderReady()
    expect(getRunPreflight('rc')).toBeDefined()
    unmount()
    expect(getRunPreflight('rc')).toBeUndefined()
    api.connection = NONE
    renderBlock()
    await screen.findByLabelText('Pod address')
    expect(getRunPreflight('rc')).toBeUndefined()
    expect(getRunBlockers('rc')).not.toEqual([])
  })
})
