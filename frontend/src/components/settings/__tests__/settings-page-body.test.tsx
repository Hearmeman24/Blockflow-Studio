/**
 * The six Settings sections: which one each `?tab=` value opens, and where
 * every setting lives. Uses the real sections over the fake settings backend.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { render as rtlRender, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'

const nav = vi.hoisted(() => ({ search: '', replace: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace }),
  useSearchParams: () => new URLSearchParams(nav.search),
}))
vi.mock('@/components/app-update/app-update-provider', () => ({
  useAppUpdate: () => ({
    status: {
      current: '0.1.15', latest: null, update_available: false, notify: false, dismissed: null, checked_at: null,
      status: 'ok', message: '', channel: 'beta', checks_enabled: true, repo: '', supported: true, install: 'git',
      restart_automatic: true,
    },
    error: undefined, isLoading: false, checkNow: vi.fn(), refresh: vi.fn(), requestUpdate: vi.fn(),
    dismiss: vi.fn(), updating: false,
  }),
}))

import { SETTINGS_TABS } from '../layout'
import { isSettingsTab, SettingsPageBody } from '../settings-page-body'
import { createFakeBackend, json, type FakeBackend } from './fake-settings-backend'
import { openSelect } from './radix-select'

let backend: FakeBackend

beforeEach(() => {
  nav.search = ''
  nav.replace.mockReset()
  backend = createFakeBackend()
  backend.override('GET /api/mcp/budget', () => json({
    ok: true,
    limits: { hour: 0, day: 5, month: null },
    mcp_budget: {
      hour: { limit_usd: 0, spent_usd: 0, remaining_usd: 0, resets_at: '2026-12-01T10:00:00+02:00' },
      day: { limit_usd: 5, spent_usd: 1.25, remaining_usd: 3.75, resets_at: '2026-12-02T00:00:00+02:00' },
    },
  }))
  backend.override('GET /api/pricing/status', () => json({
    active: 'bundled', ledger: { generated_at: '2026-11-15T13:34:29Z', entries: 1 },
    remote: { configured: true, enabled: true },
  }))
  backend.override('GET /api/settings/shortcuts', () => json({}))
  vi.stubGlobal('fetch', backend.fetch)
})

afterEach(() => vi.unstubAllGlobals())

const render = (search = '') => {
  nav.search = search
  return rtlRender(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}><SettingsPageBody /></SWRConfig>,
  )
}
const sectionTitle = () => screen.getByRole('heading', { level: 2 })
const sidebar = () => screen.getByRole('navigation', { name: 'Settings sections' })

describe('which section ?tab= opens', () => {
  test.each([
    ['', 'API keys'],
    ['tab=credentials', 'API keys'],
    ['tab=prompt-writer', 'Prompt Writer'],
    ['tab=storage', 'Files & history'],
    ['tab=costs', 'Costs'],
    ['tab=keyboard', 'Keyboard'],
    ['tab=app', 'Updates & about'],
    ['tab=nope', 'API keys'],
    ['tab=', 'API keys'],
  ])('%j opens %s', (search, title) => {
    render(search)
    expect(sectionTitle()).toHaveTextContent(title)
    expect(within(sidebar()).getByRole('link', { current: 'page' })).toHaveTextContent(title)
  })

  test('isSettingsTab accepts every registered section and nothing else', () => {
    for (const t of SETTINGS_TABS) expect(isSettingsTab(t.id)).toBe(true)
    expect(isSettingsTab('nope')).toBe(false)
    expect(isSettingsTab(null)).toBe(false)
  })
})

describe('changing section keeps the URL in step', () => {
  test('sidebar links carry the section and keep other search params', () => {
    render('from=nav&tab=storage')
    expect(within(sidebar()).getByRole('link', { name: 'Costs' })).toHaveAttribute('href', '/settings?from=nav&tab=costs')
  })

  test('the phone menu shows the section, lists all six and changes the URL', async () => {
    const user = userEvent.setup()
    render('from=nav&tab=storage')
    const menu = screen.getByRole('combobox', { name: 'Settings section' })
    expect(menu).toHaveTextContent('Files & history')
    const list = await openSelect(user, menu)
    expect(list.getAllByRole('option').map((o) => o.textContent)).toEqual(SETTINGS_TABS.map((t) => t.label))
    await user.click(list.getByRole('option', { name: 'Keyboard' }))
    expect(nav.replace).toHaveBeenCalledWith('/settings?from=nav&tab=keyboard')
  })
})

describe('where every setting lives', () => {
  const groupTitles = () => screen.queryAllByRole('heading', { level: 3 }).map((h) => h.textContent)

  test('API keys: Kie and PiAPI only', async () => {
    const { container } = render('tab=credentials')
    expect(await screen.findByRole('button', { name: 'Add key for Kie' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'PiAPI' })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'OpenRouter' })).not.toBeInTheDocument()
    expect(container).not.toHaveTextContent(/tmpfiles|ollama/i)
  })

  test('Prompt Writer: OpenRouter, then the local servers and the custom server', async () => {
    render('tab=prompt-writer')
    expect(await screen.findByRole('button', { name: 'Add key for OpenRouter' })).toBeInTheDocument()
    expect(groupTitles()).toEqual(['Local servers', 'Custom server'])
    expect(await screen.findByRole('textbox', { name: 'Ollama address' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'LM Studio address' })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Kie' })).not.toBeInTheDocument()
  })

  test('Files & history: folder, history and the file choice; earlier folders only when there are any', async () => {
    render('tab=storage')
    expect(await screen.findByRole('textbox', { name: 'Output folder' })).toBeInTheDocument()
    expect(await screen.findByRole('combobox', { name: 'Keep run history' })).toBeInTheDocument()
    expect(screen.getAllByRole('radio')).toHaveLength(2)
    expect(groupTitles()).toEqual(['If a provider refuses a local file'])
  })

  test('Files & history lists earlier folders last', async () => {
    backend.folder.previous = ['/Volumes/Old/Out']
    render('tab=storage')
    await waitFor(() => expect(groupTitles()).toEqual(['If a provider refuses a local file', 'Earlier output folders']))
  })

  test('Costs: the MCP budget and the price list', async () => {
    render('tab=costs')
    expect(groupTitles()).toEqual(['MCP budget', 'Price list'])
    expect(await screen.findByRole('textbox', { name: /per month/i })).toBeInTheDocument()
    expect(await screen.findByRole('switch', { name: 'Keep cost estimates current' })).toBeInTheDocument()
  })

  test('Keyboard: the main switch and the two groups', () => {
    render('tab=keyboard')
    expect(screen.getByRole('switch', { name: 'Use keyboard shortcuts' })).toBeInTheDocument()
    expect(groupTitles()).toEqual(['Move around', 'Add blocks'])
  })

  test('Updates & about: one version, the update settings and the links', () => {
    render('tab=app')
    expect(screen.getAllByText('0.1.15')).toHaveLength(1)
    expect(screen.getByRole('switch', { name: 'Check for updates automatically' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Update channel' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /GitHub/ }))
      .toHaveAttribute('href', 'https://github.com/Hearmeman24/Blockflow-Studio')
    expect(screen.getByRole('link', { name: /Documentation/ }))
      .toHaveAttribute('href', 'https://github.com/Hearmeman24/Blockflow-Studio#readme')
  })
})

test.each(SETTINGS_TABS.map((t) => t.id))('%s: no div inside a p, while loading or ready', async (tab) => {
  const { container } = render(`tab=${tab}`)
  expect(container.querySelector('p div')).toBeNull()
  await waitFor(() => expect(container.querySelector('[data-slot="skeleton"]')).toBeNull())
  expect(container.querySelector('p div, p p, p ul')).toBeNull()
})
