import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const swrMocks = vi.hoisted(() => ({ mutate: vi.fn() }))
vi.mock('swr', () => ({ mutate: swrMocks.mutate }))

const toastMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMocks }))

import { PromptWriterSection } from '../prompt-writer-section'
import { createFakeBackend, json, type FakeBackend } from './fake-settings-backend'

const OR_KEY = 'sk-or-v1-SECRET-0123456789abcdefQRST'
let backend: FakeBackend

function setup(initial: Record<string, string> = {}, prefs: Record<string, string> = {}) {
  backend = createFakeBackend(initial)
  for (const [name, value] of Object.entries(prefs)) backend.prefs.set(name, value)
  vi.stubGlobal('fetch', backend.fetch)
  const user = userEvent.setup()
  const view = render(<PromptWriterSection />)
  return { user, ...view }
}

const openRouterRow = async () => {
  const row = () => screen.getByRole('group', { name: 'OpenRouter' })
  await waitFor(() => expect(within(row()).getByText(/^(no key|key saved)$/i)).toBeInTheDocument())
  return row()
}

beforeEach(() => {
  swrMocks.mutate.mockReset()
  Object.values(toastMocks).forEach((m) => m.mockReset())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('OpenRouter row', () => {
  test('is optional and in the Prompt Writer section, with no check before a key is saved', async () => {
    setup()
    const card = await openRouterRow()
    expect(screen.getByRole('heading', { level: 2, name: 'Prompt Writer' })).toBeInTheDocument()
    expect(screen.getByText(/turn short ideas into full prompts/i)).toHaveTextContent("You don't need one to generate.")
    expect(within(card).getByText('No key')).toBeInTheDocument()
    expect(within(card).queryByRole('button', { name: /^check openrouter key$/i })).not.toBeInTheDocument()
  })

  test('add a key: saved, masked, never in the DOM, Prompt Writer revalidated, generation catalog untouched', async () => {
    const { user, container } = setup()
    const card = await openRouterRow()
    await user.click(within(card).getByRole('button', { name: /^add key for openrouter$/i }))
    const input = within(card).getByLabelText('OpenRouter API key')
    expect(input).toHaveAttribute('type', 'password')
    await user.type(input, OR_KEY)
    await user.click(within(card).getByRole('button', { name: /save key/i }))

    await waitFor(() => expect(within(card).getByText('Key saved')).toBeInTheDocument())
    expect(within(card).getByText('••••QRST')).toBeInTheDocument()
    expect(backend.keys.get('openrouter_api_key')).toBe(OR_KEY)
    expect(container.innerHTML).not.toContain(OR_KEY)
    expect(container.innerHTML).not.toContain('SECRET')
    expect(swrMocks.mutate).toHaveBeenCalledWith('/api/blocks/prompt_writer/providers')
    expect(swrMocks.mutate).not.toHaveBeenCalledWith('/api/providers/catalog')
    expect(toastMocks.success).toHaveBeenCalledWith('OpenRouter key saved.')
  })

  test('replace a key', async () => {
    const { user, container } = setup({ openrouter_api_key: 'sk-or-v1-old-key-000000001111' })
    const card = await openRouterRow()
    expect(within(card).getByText('••••1111')).toBeInTheDocument()
    await user.click(within(card).getByRole('button', { name: /^replace openrouter key$/i }))
    await user.type(within(card).getByLabelText('New OpenRouter API key'), OR_KEY)
    await user.click(within(card).getByRole('button', { name: /save key/i }))
    await waitFor(() => expect(within(card).getByText('••••QRST')).toBeInTheDocument())
    expect(backend.keys.get('openrouter_api_key')).toBe(OR_KEY)
    expect(container.innerHTML).not.toContain(OR_KEY)
  })

  test('remove a key after confirming', async () => {
    const { user } = setup({ openrouter_api_key: OR_KEY })
    const card = await openRouterRow()
    await user.click(within(card).getByRole('button', { name: /^remove openrouter key$/i }))
    await user.click(await screen.findByRole('button', { name: 'Remove key' }))
    await waitFor(() => expect(within(card).getByText('No key')).toBeInTheDocument())
    expect(backend.keys.has('openrouter_api_key')).toBe(false)
    expect(backend.calls()).toContain('DELETE /api/settings/credentials/openrouter_api_key')
    expect(swrMocks.mutate).toHaveBeenCalledWith('/api/blocks/prompt_writer/providers')
  })

  test('check key calls the Prompt Writer check, not the generation provider check', async () => {
    const { user } = setup({ openrouter_api_key: OR_KEY })
    const card = await openRouterRow()
    await user.click(within(card).getByRole('button', { name: /^check openrouter key$/i }))
    expect(await within(card).findByText('Valid')).toBeInTheDocument()
    expect(within(card).getByText('OpenRouter accepted the key.')).toBeInTheDocument()
    expect(backend.calls()).toContain('POST /api/blocks/prompt_writer/check-key')
    expect(backend.calls().some((c) => c.includes('/api/providers/'))).toBe(false)
  })

  test('check key shows a rejected key', async () => {
    const { user } = setup({ openrouter_api_key: OR_KEY })
    backend.checks.set('openrouter', { ok: true, valid: false, message: 'OpenRouter rejected the key.' })
    const card = await openRouterRow()
    await user.click(within(card).getByRole('button', { name: /^check openrouter key$/i }))
    expect(await within(card).findByText('Invalid')).toBeInTheDocument()
  })

  test('a rejected value shows the server message and is not stored', async () => {
    const { user } = setup()
    backend.override('PUT /api/settings/credentials/openrouter_api_key',
      () => json({ detail: 'API key must not contain spaces or line breaks.' }, 422))
    const card = await openRouterRow()
    await user.click(within(card).getByRole('button', { name: /^add key for openrouter$/i }))
    await user.type(within(card).getByLabelText('OpenRouter API key'), 'has a space')
    await user.click(within(card).getByRole('button', { name: /save key/i }))
    expect(await within(card).findByRole('alert')).toHaveTextContent('API key must not contain spaces or line breaks.')
    expect(backend.keys.has('openrouter_api_key')).toBe(false)
  })
})

describe('Local servers', () => {
  test('shows each server with its default', async () => {
    setup()
    const ollama = await screen.findByLabelText('Ollama address')
    expect(ollama).toHaveValue('')
    expect(ollama).toHaveAttribute('placeholder', 'http://localhost:11434')
    expect(screen.getByLabelText('LM Studio address')).toHaveAttribute('placeholder', 'http://localhost:1234')
    expect(screen.getByText('Using the default, http://localhost:11434.')).toBeInTheDocument()
  })

  test('saves a URL, shows the stored value and revalidates the Prompt Writer', async () => {
    const { user } = setup()
    const input = await screen.findByLabelText('LM Studio address')
    await user.type(input, 'http://192.168.1.20:1234/')
    const form = input.closest('form')!
    await user.click(within(form).getByRole('button', { name: /^save/i }))
    await waitFor(() => expect(backend.prefs.get('lmstudio_base_url')).toBe('http://192.168.1.20:1234'))
    expect(await screen.findByText('Using http://192.168.1.20:1234.')).toBeInTheDocument()
    expect(input).toHaveValue('http://192.168.1.20:1234')
    expect(swrMocks.mutate).toHaveBeenCalledWith('/api/blocks/prompt_writer/providers')
  })

  test('shows the validation message for an invalid URL and keeps the old value', async () => {
    const { user } = setup({}, { ollama_base_url: 'http://localhost:9999' })
    const input = await screen.findByLabelText('Ollama address')
    expect(input).toHaveValue('http://localhost:9999')
    await user.clear(input)
    await user.type(input, 'ftp://nope')
    await user.click(within(input.closest('form')!).getByRole('button', { name: /^save/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The URL must start with http:// or https://.')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(backend.prefs.get('ollama_base_url')).toBe('http://localhost:9999')
  })

  test('Use default clears the saved URL', async () => {
    const { user } = setup({}, { ollama_base_url: 'http://10.0.0.2:11434' })
    const input = await screen.findByLabelText('Ollama address')
    await user.click(within(input.closest('form')!).getByRole('button', { name: /^use default/i }))
    await waitFor(() => expect(backend.prefs.get('ollama_base_url')).toBe(''))
    expect(input).toHaveValue('')
    expect(screen.getByText('Using the default, http://localhost:11434.')).toBeInTheDocument()
  })

  test('shows an error with a retry when the prefs cannot be loaded', async () => {
    backend = createFakeBackend()
    let fail = true
    backend.override('GET /api/settings/app-prefs/ollama_base_url', () => (fail
      ? json({ detail: 'database is locked' }, 500)
      : json({ name: 'ollama_base_url', value: null })))
    vi.stubGlobal('fetch', backend.fetch)
    const user = userEvent.setup()
    render(<PromptWriterSection />)
    expect(await screen.findByText('Could not load the local server settings')).toBeInTheDocument()
    fail = false
    const section = screen.getByRole('region', { name: 'Local servers' })
    await user.click(within(section).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByLabelText('Ollama address')).toBeInTheDocument()
  })

  test('keeps the fact that a server is available only while it runs with a model', async () => {
    setup()
    expect(screen.getByText(/available only while it's running with a model/i))
      .toHaveTextContent('on the computer running BlockFlow')
    await screen.findByLabelText('Ollama address')
  })

  test('loading keeps both server rows in place', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    render(<PromptWriterSection />)
    const servers = screen.getByRole('region', { name: 'Local servers' })
    expect(servers).toHaveTextContent('Ollama')
    expect(servers).toHaveTextContent('LM Studio')
    expect(servers.querySelector('[data-slot="skeleton"]')).not.toBeNull()
    expect(within(servers).queryByRole('textbox')).not.toBeInTheDocument()
  })

  test('Save is enabled only after a change, and a second save waits for the first', async () => {
    const { user } = setup()
    let release!: () => void
    backend.override('PUT /api/settings/app-prefs/ollama_base_url', () => new Promise<Response>((resolve) => {
      release = () => {
        backend.prefs.set('ollama_base_url', 'http://10.0.0.2:11434')
        resolve(json({ saved: true }))
      }
    }))
    const input = await screen.findByLabelText('Ollama address')
    const save = within(input.closest('form')!).getByRole('button', { name: /^sav/i })
    expect(save).toBeDisabled()
    await user.type(input, 'http://10.0.0.2:11434{Enter}{Enter}')
    expect(save).toBeDisabled()
    expect(save).toHaveTextContent('Saving…')
    expect(backend.calls().filter((c) => c.startsWith('PUT'))).toHaveLength(1)
    release()
    expect(await screen.findByText('Using http://10.0.0.2:11434.')).toBeInTheDocument()
    expect(save).toBeDisabled()
  })
})

describe('Custom server', () => {
  const URL = 'http://llm.example:4000/v1'
  const KEY = 'sk-custom-SECRET-0123456789WXYZ'
  const section = () => screen.getByRole('region', { name: 'Custom server' })
  const address = () => screen.findByLabelText('Custom server address')

  test('without an address there is no key row, check or remove', async () => {
    setup()
    expect(await address()).toHaveValue('')
    expect(section()).toHaveTextContent('OpenAI-compatible')
    expect(within(section()).queryByRole('button', { name: /key|check|remove/i })).not.toBeInTheDocument()
  })

  test('save an address, then add a key that is never shown', async () => {
    const { user, container } = setup()
    await user.type(await address(), 'http://llm.example:4000{Enter}')
    await waitFor(() => expect(backend.prefs.get('custom_llm_base_url')).toBe(URL))
    expect(await address()).toHaveValue(URL)
    await user.click(await within(section()).findByRole('button', { name: 'Add key for Custom server' }))
    expect(section()).not.toHaveTextContent('You pay')
    await user.type(within(section()).getByLabelText('Custom server API key'), KEY)
    await user.click(within(section()).getByRole('button', { name: 'Save key' }))
    expect(await within(section()).findByText('••••WXYZ')).toBeInTheDocument()
    expect(backend.keys.get('custom_llm_api_key')).toBe(KEY)
    expect(container.innerHTML).not.toContain('SECRET')
    expect(swrMocks.mutate).toHaveBeenCalledWith('/api/blocks/prompt_writer/providers')
  })

  test('says that changing the address deletes the key, and shows it gone afterwards', async () => {
    const { user } = setup({ custom_llm_api_key: KEY }, { custom_llm_base_url: URL })
    const input = await address()
    expect(await within(section()).findByText('••••WXYZ')).toBeInTheDocument()
    expect(input).toHaveAccessibleDescription(/changing or removing the address deletes its saved key/i)
    await user.clear(input)
    await user.type(input, 'http://other.example/v1{Enter}')
    expect(await within(section()).findByText('No key')).toBeInTheDocument()
    expect(backend.keys.has('custom_llm_api_key')).toBe(false)
  })

  test('remove clears the address and its key', async () => {
    const { user } = setup({ custom_llm_api_key: KEY }, { custom_llm_base_url: URL })
    await address()
    await user.click(within(section()).getByRole('button', { name: 'Remove Custom server address' }))
    await waitFor(() => expect(backend.prefs.get('custom_llm_base_url')).toBe(''))
    expect(await address()).toHaveValue('')
    expect(backend.keys.has('custom_llm_api_key')).toBe(false)
    expect(within(section()).queryByText('API key')).not.toBeInTheDocument()
  })

  test.each([
    [{ ok: true, models: 2, message: 'Listed 2 models.' }, 'Connected'],
    [{ ok: true, models: null, message: 'Type a model ID.' }, 'No model list'],
    [{ ok: false, models: null, message: 'No server is answering.' }, 'Not connected'],
  ])('check shows %o as "%s", never as a valid key', async (body, name) => {
    const { user } = setup({ custom_llm_api_key: KEY }, { custom_llm_base_url: URL })
    backend.override('POST /api/blocks/prompt_writer/check-server', () => json(body))
    await address()
    await user.click(within(section()).getByRole('button', { name: 'Check Custom server' }))
    expect(await within(section()).findByText(name)).toBeInTheDocument()
    expect(within(section()).getByText(body.message)).toBeInTheDocument()
    expect(within(section()).queryByText('Valid')).not.toBeInTheDocument()
  })

  test('a check that fails says so, and an unsaved address cannot be checked', async () => {
    const { user } = setup({}, { custom_llm_base_url: URL })
    backend.override('POST /api/blocks/prompt_writer/check-server', () => json({}, 500))
    const input = await address()
    const check = within(section()).getByRole('button', { name: 'Check Custom server' })
    await user.click(check)
    expect(await within(section()).findByText('Not checked')).toBeInTheDocument()
    await user.type(input, '/x')
    expect(check).toBeDisabled()
  })

  test('a late check result is dropped after the address changes', async () => {
    const { user } = setup({}, { custom_llm_base_url: URL })
    let release!: (r: Response) => void
    backend.override('POST /api/blocks/prompt_writer/check-server', () => new Promise<Response>((r) => { release = r }))
    const input = await address()
    await user.click(within(section()).getByRole('button', { name: 'Check Custom server' }))
    await user.type(input, '/x{Enter}')
    await waitFor(() => expect(backend.prefs.get('custom_llm_base_url')).toBe(`${URL}/x`))
    await screen.findByDisplayValue(`${URL}/x`)
    release(json({ ok: true, models: 9, message: 'old server' }))
    await new Promise((r) => setTimeout(r, 0))
    expect(within(section()).queryByText('old server')).not.toBeInTheDocument()
  })
})
