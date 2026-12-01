import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const toastMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMocks }))

import { FilesSection } from '../files-section'
import { createFakeBackend, DEFAULT_FOLDER, json, type FakeBackend } from './fake-settings-backend'

let backend: FakeBackend

function setup(configure?: (b: FakeBackend) => void) {
  backend = createFakeBackend()
  configure?.(backend)
  vi.stubGlobal('fetch', backend.fetch)
  const user = userEvent.setup()
  render(<FilesSection />)
  return {
    user,
    input: () => screen.getByLabelText(/^output folder$/i),
    save: () => screen.getByRole('button', { name: 'Save output folder' }),
    choose: () => screen.getByRole('button', { name: /choose folder/i }),
  }
}

const folderPuts = () => backend.fetch.mock.calls
  .filter(([input, init]) => String(input) === '/api/settings/app-prefs/output_dir' && init?.method === 'PUT')
  .map(([, init]) => JSON.parse(String(init?.body)).value)

beforeEach(() => Object.values(toastMocks).forEach((m) => m.mockReset()))
afterEach(() => vi.unstubAllGlobals())

describe('Output folder and earlier folders', () => {
  test('loading skeleton, then the folder in use and a pre-filled field', async () => {
    let release!: () => void
    const { input } = setup((b) => b.override('GET /api/settings/output-folder', () => new Promise((resolve) => {
      release = () => resolve(json({
        in_use: DEFAULT_FOLDER, default: DEFAULT_FOLDER, configured: null,
        configured_unavailable: false, previous: [], picker: { available: true, reason: null },
      }))
    })))
    expect(screen.getByText(/loading the output folder/i)).toBeInTheDocument()
    release()
    await waitFor(() => expect(input()).toHaveValue(DEFAULT_FOLDER))
    // The path in use is the field's value: it is not repeated as text.
    expect(document.body).not.toHaveTextContent(DEFAULT_FOLDER)
    expect(input()).toHaveAccessibleDescription(/new files are saved here, on the computer running blockflow\./i)
    expect(screen.queryByRole('button', { name: /use default/i })).not.toBeInTheDocument()
    expect(screen.getByText(/earlier files stay where they are and remain available/i)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/restart/i)
  })

  test('error with retry', async () => {
    let fail = true
    const { user, input } = setup((b) => b.override('GET /api/settings/output-folder', () => (fail
      ? json({ detail: 'database is locked' }, 500)
      : json({ in_use: DEFAULT_FOLDER, default: DEFAULT_FOLDER, configured: null,
        configured_unavailable: false, previous: [], picker: { available: true, reason: null } }))))
    expect(await screen.findByText(/could not load the output folder/i)).toBeInTheDocument()
    expect(screen.getByText(/database is locked/i)).toBeInTheDocument()
    fail = false
    await user.click(screen.getByRole('button', { name: /retry/i }))
    await waitFor(() => expect(input()).toHaveValue(DEFAULT_FOLDER))
  })

  test('choose and save: the new folder is in use at once, the old one is listed', async () => {
    const chosen = 'E:\\BlockFlow Ünï'
    const { user, input, save, choose } = setup((b) => {
      b.folder.choose = { status: 'chosen', path: chosen }
    })
    await waitFor(() => expect(input()).toHaveValue(DEFAULT_FOLDER))
    expect(save()).toBeDisabled()

    await user.click(choose())
    await waitFor(() => expect(input()).toHaveValue(chosen))
    await user.click(save())

    await waitFor(() => expect(folderPuts()).toEqual([chosen]))
    await waitFor(() => expect(save()).toBeDisabled())
    expect(input()).toHaveValue(chosen)
    expect(document.body).not.toHaveTextContent(/in use now/i)
    expect(toastMocks.success).toHaveBeenCalledWith(expect.stringMatching(/new files are saved to/i))
    expect(toastMocks.success.mock.calls[0][0]).not.toMatch(/restart/i)
    const earlier = await screen.findByRole('list', { name: /earlier output folders/i })
    expect(earlier).toHaveTextContent(DEFAULT_FOLDER)
  })

  test('a rejected folder shows the reason and keeps what was typed', async () => {
    const { user, input, save } = setup()
    await waitFor(() => expect(input()).toHaveValue(DEFAULT_FOLDER))
    await user.clear(input())
    await user.type(input(), 'nope/relative')
    await user.click(save())
    expect(await screen.findByRole('alert')).toHaveTextContent(/full folder path/i)
    expect(input()).toHaveValue('nope/relative')
    expect(backend.prefs.has('output_dir')).toBe(false)
  })

  test('use default folder clears the saved choice', async () => {
    const { user } = setup((b) => b.prefs.set('output_dir', '/Volumes/Ext/Out'))
    await user.click(await screen.findByRole('button', { name: 'Use default output folder' }))
    await waitFor(() => expect(folderPuts()).toEqual(['']))
    expect(backend.prefs.get('output_dir')).toBe('')
  })

  test('picker unavailable: the button is disabled with the reason; typing still works', async () => {
    const { user, input, choose, save } = setup((b) => {
      b.folder.picker = { available: false, reason: 'There is no desktop display for a folder dialog.' }
    })
    await waitFor(() => expect(input()).toHaveValue(DEFAULT_FOLDER))
    expect(choose()).toBeDisabled()
    expect(screen.getByText(/no desktop display/i)).toBeInTheDocument()
    await user.clear(input())
    await user.type(input(), '/Users/ana/Typed')
    await user.click(save())
    await waitFor(() => expect(folderPuts()).toEqual(['/Users/ana/Typed']))
  })

  test('a saved folder that is missing is explained', async () => {
    setup((b) => b.override('GET /api/settings/output-folder', () => json({
      in_use: DEFAULT_FOLDER, default: DEFAULT_FOLDER, configured: '/Volumes/Unplugged/Out',
      configured_unavailable: true, previous: [], picker: { available: true, reason: null },
    })))
    const warning = await screen.findByText(/isn't available/i)
    expect(warning).toHaveTextContent('/Volumes/Unplugged/Out')
    expect(warning).toHaveTextContent(`New files go to ${DEFAULT_FOLDER} until it is back.`)
    expect(screen.getByLabelText(/^output folder$/i)).toHaveValue('/Volumes/Unplugged/Out')
    expect(screen.getAllByText(DEFAULT_FOLDER)).toHaveLength(1)
  })

  test('earlier folders: stop reading one after a confirmation', async () => {
    const { user } = setup((b) => {
      b.folder.previous = ['/Volumes/Old/Out', '/Users/ana/Older']
    })
    const list = await screen.findByRole('list', { name: /earlier output folders/i })
    expect(list).toHaveTextContent('/Volumes/Old/Out')
    expect(list).toHaveTextContent('/Users/ana/Older')

    await user.click(screen.getByRole('button', { name: /stop reading \/volumes\/old\/out/i }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent(/will show as missing/i)
    expect(dialog).toHaveTextContent(/nothing is deleted/i)

    await user.click(within(dialog).getByRole('button', { name: /cancel/i }))
    expect(backend.folder.previous).toEqual(['/Volumes/Old/Out', '/Users/ana/Older'])

    await user.click(screen.getByRole('button', { name: /stop reading \/volumes\/old\/out/i }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /stop reading/i }))
    await waitFor(() => expect(backend.folder.previous).toEqual(['/Users/ana/Older']))
    await waitFor(() => expect(screen.getByRole('list', { name: /earlier output folders/i }))
      .not.toHaveTextContent('/Volumes/Old/Out'))
  })

  test('a failed re-read after a save keeps the section and the saved folder in the field', async () => {
    const chosen = '/Users/ana/New Out'
    let reads = 0
    const { user, input, save } = setup((b) => {
      b.folder.choose = { status: 'chosen', path: chosen }
      b.override('GET /api/settings/output-folder', () => {
        reads += 1
        if (reads > 1) return json({ detail: 'database is locked' }, 500)
        return json({ in_use: DEFAULT_FOLDER, default: DEFAULT_FOLDER, configured: null,
          configured_unavailable: false, previous: [], picker: { available: true, reason: null } })
      })
    })
    await waitFor(() => expect(input()).toHaveValue(DEFAULT_FOLDER))
    await user.clear(input())
    await user.type(input(), chosen)
    await user.click(save())
    await waitFor(() => expect(folderPuts()).toEqual([chosen]))
    await waitFor(() => expect(reads).toBe(2))
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByText(/could not load the output folder/i)).not.toBeInTheDocument()
    expect(input()).toHaveValue(chosen)
  })

  test('typing while the folder is re-read after a save is not overwritten', async () => {
    let release: (() => void) | null = null
    let reads = 0
    const status = (inUse: string) => json({ in_use: inUse, default: DEFAULT_FOLDER, configured: inUse,
      configured_unavailable: false, previous: [], picker: { available: true, reason: null } })
    const { user, input, save } = setup((b) => {
      b.override('GET /api/settings/output-folder', () => {
        reads += 1
        if (reads === 1) return status(DEFAULT_FOLDER)
        return new Promise<Response>((resolve) => { release = () => resolve(status('/Users/ana/A')) })
      })
    })
    await waitFor(() => expect(input()).toHaveValue(DEFAULT_FOLDER))
    await user.clear(input())
    await user.type(input(), '/Users/ana/A')
    await user.click(save())
    await waitFor(() => expect(release).not.toBeNull())
    await user.clear(input())
    await user.type(input(), '/Users/ana/B')
    release!()
    // The re-read landed: a saved folder can be reset to the default.
    await screen.findByRole('button', { name: 'Use default output folder' })
    expect(input()).toHaveValue('/Users/ana/B')
  })

  test('the choose button can be tried again after the dialog was unavailable', async () => {
    const { user, input, choose } = setup((b) => {
      b.folder.choose = { status: 'unavailable', message: 'Could not reach BlockFlow to open a folder dialog.' }
    })
    await waitFor(() => expect(input()).toHaveValue(DEFAULT_FOLDER))
    await user.click(choose())
    expect(await screen.findByText(/could not reach blockflow/i)).toBeInTheDocument()
    expect(choose()).toBeEnabled()
    backend.folder.choose = { status: 'chosen', path: '/Users/ana/Picked' }
    await user.click(choose())
    await waitFor(() => expect(input()).toHaveValue('/Users/ana/Picked'))
  })

  test('stop reading is disabled while the change is being sent', async () => {
    const { user } = setup((b) => {
      b.folder.previous = ['/Volumes/Old/Out']
      b.override('POST /api/settings/output-folder/forget', () => new Promise<Response>(() => {}))
    })
    const trigger = await screen.findByRole('button', { name: /stop reading \/volumes\/old\/out/i })
    await user.click(trigger)
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /stop reading/i }))
    await waitFor(() => expect(screen.getByRole('button', { name: /stop reading \/volumes\/old\/out/i })).toBeDisabled())
  })

  test('no earlier folders: no list', async () => {
    const { input } = setup()
    await waitFor(() => expect(input()).toHaveValue(DEFAULT_FOLDER))
    expect(screen.queryByRole('list', { name: /earlier output folders/i })).not.toBeInTheDocument()
  })

  test('an earlier folder that is missing says Not found', async () => {
    setup((b) => b.override('GET /api/settings/output-folder', () => json({
      in_use: DEFAULT_FOLDER, default: DEFAULT_FOLDER, configured: null, configured_unavailable: false,
      previous: [{ path: '/Volumes/Gone', available: false }, { path: '/Users/ana/Old', available: true }],
      picker: { available: true, reason: null },
    })))
    const list = await screen.findByRole('list', { name: /earlier output folders/i })
    const [gone, kept] = within(list).getAllByRole('listitem')
    expect(gone).toHaveTextContent('/Volumes/Gone')
    expect(within(gone).getByText('Not found')).toBeInTheDocument()
    expect(within(kept).queryByText('Not found')).not.toBeInTheDocument()
    expect(screen.getByText('BlockFlow still reads these, so older runs keep working.')).toBeInTheDocument()
  })

  test('the folder in use is shown when it differs from the saved one for another reason', async () => {
    setup((b) => b.override('GET /api/settings/output-folder', () => json({
      in_use: '/Users/ana/Now', default: DEFAULT_FOLDER, configured: '/Users/ana/Saved',
      configured_unavailable: false, previous: [], picker: { available: true, reason: null },
    })))
    expect(await screen.findByText(/in use now/i)).toHaveTextContent('/Users/ana/Now')
  })
})
