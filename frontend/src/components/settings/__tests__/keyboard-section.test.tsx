import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, act, waitFor, within } from '@testing-library/react'
import { KeyboardSection } from '../keyboard-section'
import { ShortcutPrefsProvider } from '@/lib/settings/shortcuts-client'
import { KEYMAP } from '@/lib/pipeline/keymap'

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (init?.method === 'PUT') {
      return new Response(init.body as string, { status: 200 })
    }
    return new Response('{}', { status: 200 })
  })
})

function renderTab() {
  return render(
    <ShortcutPrefsProvider>
      <KeyboardSection />
    </ShortcutPrefsProvider>,
  )
}

describe('KeyboardSection', () => {
  it('renders a row per KEYMAP entry, plus the master row', async () => {
    renderTab()
    await waitFor(() =>
      expect(screen.getByLabelText('Use keyboard shortcuts')).toBeTruthy(),
    )
    for (const def of KEYMAP) {
      expect(screen.getByTestId(`shortcut-row-${def.id}`)).toBeTruthy()
    }
  })

  it('toggling the master switch PUTs __master__ false', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    renderTab()
    const masterSwitch = await waitFor(() =>
      screen.getByLabelText('Use keyboard shortcuts'),
    )
    await act(async () => {
      masterSwitch.click()
    })
    await waitFor(() => {
      const putCalls = fetchSpy.mock.calls.filter(
        ([, opts]) =>
          (opts as RequestInit | undefined)?.method === 'PUT' &&
          ((opts as RequestInit).body as string).includes('__master__'),
      )
      expect(putCalls.length).toBeGreaterThan(0)
    })
  })

  it('row switches are disabled when masterEnabled is false', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ __master__: false }), { status: 200 }),
    )
    renderTab()
    await waitFor(() => {
      const row = screen.getByTestId(`shortcut-row-${KEYMAP[0].id}`)
      const sw = row.querySelector('button[role="switch"]')
      expect(sw?.getAttribute('disabled')).not.toBeNull()
    })
  })

  it('toggling a row switch PUTs that id', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    renderTab()
    const target = KEYMAP.find((k) => k.id === 'insert-downstream')!
    const row = await waitFor(() =>
      screen.getByTestId(`shortcut-row-${target.id}`),
    )
    const sw = row.querySelector('button[role="switch"]') as HTMLButtonElement
    await act(async () => {
      sw.click()
    })
    await waitFor(() => {
      const putCalls = fetchSpy.mock.calls.filter(
        ([, opts]) =>
          (opts as RequestInit | undefined)?.method === 'PUT' &&
          ((opts as RequestInit).body as string).includes('insert-downstream'),
      )
      expect(putCalls.length).toBeGreaterThan(0)
    })
  })

  it('shows keys as symbols, with readable names for screen readers', () => {
    renderTab()
    const keys = (id: string) => screen.getByTestId(`shortcut-row-${id}`)
    const shown = (id: string) => [...keys(id).querySelectorAll('kbd')].map((k) => k.textContent)
    expect(shown('nav-right')).toEqual(['→'])
    expect(shown('nav-left')).toEqual(['←'])
    expect(shown('nav-up')).toEqual(['↑'])
    expect(shown('nav-down')).toEqual(['↓'])
    expect(shown('clear-selection')).toEqual(['Esc'])
    expect(shown('insert-downstream')).toEqual(['A'])
    expect(shown('insert-upstream')).toEqual(['Shift', 'A'])
    const described = (id: string) => within(keys(id)).getByRole('switch')
    expect(described('nav-right')).toHaveAccessibleDescription('Right arrow')
    expect(described('nav-up')).toHaveAccessibleDescription('Up arrow')
    expect(described('clear-selection')).toHaveAccessibleDescription('Escape')
    expect(described('insert-upstream')).toHaveAccessibleDescription('Shift + A')
    for (const def of KEYMAP) expect(described(def.id)).toHaveAccessibleName(def.description)
  })

  it('leaves the stored combos as they are', () => {
    expect(KEYMAP.map((k) => k.combo)).toEqual(
      ['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'Escape', 'A', 'Shift+A'])
  })
})
