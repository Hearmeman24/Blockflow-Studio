/**
 * The /settings shell: the section links (desktop), the section menu (phones)
 * and the content area. Each section is tested on its own; the URL wiring is
 * tested in settings-page-body.test.tsx.
 */
import { describe, expect, test, vi } from 'vitest'
import { render as rtlRender, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { CREDITS_PANEL_CLEARANCE } from '@/components/credits-panel'
import { SIDE_NAV_CLEARANCE } from '@/components/sidebar'
import { SettingsLayout, SETTINGS_TABS, type SettingsTabId } from '../layout'
import { openSelect } from './radix-select'

function render(activeTab: SettingsTabId = 'credentials', onTabChange = vi.fn()) {
  const view = rtlRender(
    <SettingsLayout activeTab={activeTab} hrefFor={(tab) => `/settings?tab=${tab}`} onTabChange={onTabChange}>
      <div data-testid="content">my section</div>
    </SettingsLayout>,
  )
  return { ...view, onTabChange }
}
const sidebar = () => within(screen.getByRole('navigation', { name: 'Settings sections' }))

describe('SettingsLayout', () => {
  test('SETTINGS_TABS lists the sections in order, with their ?tab= ids', () => {
    expect(SETTINGS_TABS.map((t) => [t.id, t.label])).toEqual([
      ['credentials', 'API keys'],
      ['prompt-writer', 'Prompt Writer'],
      ['storage', 'Files & history'],
      ['costs', 'Costs'],
      ['keyboard', 'Keyboard'],
      ['app', 'Updates & about'],
    ])
  })

  test('the sidebar is real links with labels only', () => {
    render()
    const links = sidebar().getAllByRole('link')
    expect(links.map((l) => l.textContent)).toEqual(SETTINGS_TABS.map((t) => t.label))
    expect(links.map((l) => l.getAttribute('href'))).toEqual(SETTINGS_TABS.map((t) => `/settings?tab=${t.id}`))
    expect(sidebar().queryByRole('button')).not.toBeInTheDocument()
  })

  test('only the current section has aria-current', () => {
    render('storage')
    expect(sidebar().getByRole('link', { name: 'Files & history' })).toHaveAttribute('aria-current', 'page')
    expect(sidebar().getAllByRole('link', { current: 'page' })).toHaveLength(1)
  })

  test('the phone menu replaces the sidebar below md', () => {
    render()
    const menu = screen.getByRole('combobox', { name: 'Settings section' })
    expect(menu).toHaveClass('w-full')
    // Radix points the menu at its own list; nothing may replace that.
    expect(menu.getAttribute('aria-controls')).toMatch(/^radix-/)
    expect(menu.closest('.md\\:hidden')).not.toBeNull()
    expect(screen.getByRole('navigation', { name: 'Settings sections' })).toHaveClass('hidden', 'md:block')
  })

  test('choosing another section in the phone menu reports it; the current one does nothing', async () => {
    const user = userEvent.setup()
    const { onTabChange } = render()
    const menu = screen.getByRole('combobox', { name: 'Settings section' })
    await user.click((await openSelect(user, menu)).getByRole('option', { name: 'API keys' }))
    expect(onTabChange).not.toHaveBeenCalled()
    await user.click((await openSelect(user, menu)).getByRole('option', { name: 'Costs' }))
    expect(onTabChange).toHaveBeenCalledExactlyOnceWith('costs')
  })

  test('renders the section in the content area', () => {
    render('app')
    expect(screen.getByTestId('content')).toHaveTextContent('my section')
  })

  test('renders the page heading "Settings" via PageHeader', () => {
    render()
    const heading = screen.getByRole('heading', { name: /^settings$/i, level: 1 })
    expect(heading.closest('header')).toBeInTheDocument()
  })

  test('keeps the standard form width and clears the top bar, credits badge and side nav', () => {
    const { container } = render()
    const classes = (container.firstChild as HTMLElement).className.split(' ')
    expect(classes).toContain('max-w-4xl')
    expect(classes).toContain(SIDE_NAV_CLEARANCE)
    for (const c of CREDITS_PANEL_CLEARANCE.split(' ')) expect(classes).toContain(c)
  })
})
