/** The folder field shared by Settings and first-run setup: when "Choose folder" is offered. */
import { act } from 'react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

import { OutputFolderField } from '../output-folder-field'

const field = (
  <OutputFolderField id="folder" value="/out" onChange={() => {}} picker={{ available: true, reason: null }} />
)
const openAt = (hostname: string) => vi.stubGlobal('location', { ...window.location, hostname })
const choose = () => screen.queryByRole('button', { name: /choose folder/i })

afterEach(() => vi.unstubAllGlobals())

describe('Choose folder', () => {
  test.each(['localhost', '127.0.0.1'])('is offered at %s', (hostname) => {
    openAt(hostname)
    render(field)
    expect(choose()).toBeEnabled()
  })

  test.each(['100.64.0.1', '192.168.1.20', 'studio.local', 'localhost.example.com'])('is not offered at %s', (hostname) => {
    openAt(hostname)
    render(field)
    expect(choose()).not.toBeInTheDocument()
    expect(screen.getByRole('textbox')).toBeEnabled()
  })

  test.each([['localhost', true], ['192.168.1.20', false]])(
    'hydrates at %s without a mismatch', async (hostname, offered) => {
      openAt(hostname)
      const container = document.createElement('div')
      document.body.append(container)
      container.innerHTML = renderToString(field)
      // The server cannot know the host, so it never renders the button.
      expect(container.querySelector('button')).toBeNull()

      const onRecoverableError = vi.fn()
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      const root = await act(async () => hydrateRoot(container, field, { onRecoverableError }))
      expect(onRecoverableError).not.toHaveBeenCalled()
      expect(consoleError).not.toHaveBeenCalled()
      expect(choose() !== null).toBe(offered)

      await act(async () => root.unmount())
      container.remove()
      consoleError.mockRestore()
    })
})
