import { beforeEach, describe, expect, test, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/lib/settings/client', () => ({
  getAssetStorageMode: vi.fn(),
  setAssetStorageMode: vi.fn(),
}))

import { getAssetStorageMode, setAssetStorageMode } from '@/lib/settings/client'
import { FileFallbackSetting } from '../file-fallback-setting'

const save = () => screen.getByRole('button', { name: /^save/i })

describe('FileFallbackSetting', () => {
  beforeEach(() => {
    vi.mocked(getAssetStorageMode).mockReset().mockResolvedValue('tmpfiles')
    vi.mocked(setAssetStorageMode).mockReset().mockResolvedValue(undefined)
  })

  test('offers exactly the local-only and tmpfiles modes', async () => {
    render(<FileFallbackSetting />)

    expect(await screen.findByRole('radio', { name: "Don't use a public link" })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Use a temporary public link' })).toBeInTheDocument()
    expect(screen.getAllByRole('radio')).toHaveLength(2)
  })

  test('loads the stored asset storage mode as the selected option', async () => {
    vi.mocked(getAssetStorageMode).mockResolvedValue('local_only')

    render(<FileFallbackSetting />)

    await waitFor(() => {
      expect(screen.getByRole('radio', { name: "Don't use a public link" })).toBeChecked()
    })
    expect(screen.getByRole('radio', { name: 'Use a temporary public link' })).not.toBeChecked()
  })

  test('Save is disabled until the selection differs from the saved mode', async () => {
    render(<FileFallbackSetting />)
    await screen.findByRole('radio', { name: "Don't use a public link" })

    // saved == staged == tmpfiles → nothing to save
    expect(save()).toBeDisabled()
  })

  test('selecting a different mode enables Save and persists on click', async () => {
    const user = userEvent.setup()
    render(<FileFallbackSetting />)

    await user.click(await screen.findByRole('radio', { name: "Don't use a public link" }))
    expect(save()).toBeEnabled()

    // Selecting does NOT auto-persist.
    expect(setAssetStorageMode).not.toHaveBeenCalled()

    await user.click(save())
    await waitFor(() => {
      expect(setAssetStorageMode).toHaveBeenCalledWith('local_only')
    })
    await waitFor(() => expect(save()).toBeDisabled())
  })

  test('a failed save surfaces the error and keeps the change unsaved', async () => {
    const user = userEvent.setup()
    vi.mocked(setAssetStorageMode).mockRejectedValue(new Error('Settings store unavailable'))
    render(<FileFallbackSetting />)

    await user.click(await screen.findByRole('radio', { name: "Don't use a public link" }))
    await user.click(save())

    expect(await screen.findByText(/settings store unavailable/i)).toBeInTheDocument()
    expect(save()).toBeEnabled()
  })

  test('a load error says so and offers a Retry that loads the setting', async () => {
    vi.mocked(getAssetStorageMode)
      .mockRejectedValueOnce(new Error('Settings store unavailable'))
      .mockResolvedValueOnce('local_only')
    const user = userEvent.setup()
    render(<FileFallbackSetting />)

    expect(await screen.findByText(/settings store unavailable/i)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('radio', { name: "Don't use a public link" })).toBeChecked())
    expect(screen.queryByText(/settings store unavailable/i)).not.toBeInTheDocument()
    expect(getAssetStorageMode).toHaveBeenCalledTimes(2)
  })

  test('no mode is shown as selected while the saved mode is loading', async () => {
    vi.mocked(getAssetStorageMode).mockImplementation(() => new Promise(() => {}))
    render(<FileFallbackSetting />)

    expect(screen.getByRole('radio', { name: "Don't use a public link" })).not.toBeChecked()
    expect(screen.getByRole('radio', { name: 'Use a temporary public link' })).not.toBeChecked()
    expect(save()).toBeDisabled()
  })

  test('says what each choice does, next to it, and when files leave the computer', async () => {
    const { container } = render(<FileFallbackSetting />)
    const local = await screen.findByRole('radio', { name: "Don't use a public link" })
    expect(local).toHaveAccessibleDescription("BlockFlow won't use tmpfiles.org. The run may fail.")
    expect(screen.getByRole('radio', { name: 'Use a temporary public link' })).toHaveAccessibleDescription(
      'Sends the file to tmpfiles.org. Anyone with the link can open it while it exists.')
    expect(screen.getByRole('radiogroup', { name: 'If a provider refuses a local file' })).toBeInTheDocument()
    expect(screen.getByText(/sent to a provider only when a generation needs them/i))
      .toHaveTextContent('stay on the computer running BlockFlow')
    // Loaders do not publish files; only a refused provider upload can go to tmpfiles.
    expect(container.textContent).not.toMatch(/loaders also create/i)
    expect(container.textContent).not.toMatch(/runpod|serverless|comfy|topaz|provider blocks/i)
  })

  test('choosing the saved option again leaves nothing to save', async () => {
    const user = userEvent.setup()
    render(<FileFallbackSetting />)
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Use a temporary public link' })).toBeChecked())
    await user.click(screen.getByRole('radio', { name: "Don't use a public link" }))
    expect(screen.getByText('Unsaved changes.')).toBeInTheDocument()
    await user.click(screen.getByRole('radio', { name: 'Use a temporary public link' }))
    expect(save()).toBeDisabled()
    expect(setAssetStorageMode).not.toHaveBeenCalled()
  })
})
