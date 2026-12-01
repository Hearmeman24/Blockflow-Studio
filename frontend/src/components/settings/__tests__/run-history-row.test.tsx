/**
 * Files & history: "Keep run history", one of 30 / 90 / 365 / forever in the
 * `run_history_retention_days` app pref, saved as soon as it is chosen.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/lib/settings/client', () => ({
  getAppPref: vi.fn(),
  setAppPref: vi.fn(),
}))

import * as client from '@/lib/settings/client'
import { RunHistoryRow } from '../run-history-row'
import { chooseOption, openSelect } from './radix-select'

const find = () => screen.findByRole('combobox', { name: 'Keep run history' })

beforeEach(() => {
  vi.mocked(client.getAppPref).mockReset()
  vi.mocked(client.setAppPref).mockReset()
})

describe('RunHistoryRow', () => {
  test('retention defaults to 90 days when unset', async () => {
    vi.mocked(client.getAppPref).mockResolvedValue(null)
    render(<RunHistoryRow />)

    const select = await find()
    expect(select).toHaveTextContent('90 days')
  })

  test('retention shows the stored value', async () => {
    vi.mocked(client.getAppPref).mockImplementation(async (name) => {
      if (name === 'run_history_retention_days') return '30'
      return null
    })

    render(<RunHistoryRow />)

    const select = await find()
    await waitFor(() => expect(select).toHaveTextContent('30 days'))
  })

  test('changing retention calls setAppPref with the selected value', async () => {
    vi.mocked(client.getAppPref).mockResolvedValue(null)
    vi.mocked(client.setAppPref).mockResolvedValue(undefined)
    const user = userEvent.setup()
    render(<RunHistoryRow />)

    const select = await find()
    await chooseOption(user, select, '1 year')

    await waitFor(() => {
      expect(client.setAppPref).toHaveBeenCalledWith('run_history_retention_days', '365')
    })
  })

  test('retention shows a loading state, not the default, until the stored value arrives', async () => {
    let answer!: (value: string | null) => void
    vi.mocked(client.getAppPref).mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    render(<RunHistoryRow />)

    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.getByTestId('retention-loading')).toBeInTheDocument()
    answer('365')
    const select = await find()
    expect(select).toHaveTextContent('1 year')
  })

  test('a retention load error says so and Retry reads it again', async () => {
    vi.mocked(client.getAppPref)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce('30')
    const user = userEvent.setup()
    render(<RunHistoryRow />)

    expect(await screen.findByText('Could not load the run history setting')).toBeInTheDocument()
    expect(screen.getByText('offline')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    const select = await find()
    expect(select).toHaveTextContent('30 days')
  })

  test('a failed retention save says so and shows the stored value again', async () => {
    vi.mocked(client.getAppPref).mockResolvedValue(null)
    vi.mocked(client.setAppPref).mockRejectedValue(new Error('HTTP 500'))
    const user = userEvent.setup()
    render(<RunHistoryRow />)

    const select = await find()
    await chooseOption(user, select, '30 days')
    expect(await screen.findByText('Could not save this setting. Try again.')).toBeInTheDocument()
    expect(select).toHaveTextContent('90 days')
  })

  test('retention cannot be changed again while a change is being saved', async () => {
    vi.mocked(client.getAppPref).mockResolvedValue(null)
    vi.mocked(client.setAppPref).mockImplementation(() => new Promise(() => {}))
    const user = userEvent.setup()
    render(<RunHistoryRow />)

    const select = await find()
    await chooseOption(user, select, '30 days')
    expect(select).toHaveTextContent('30 days')
    expect(select).toBeDisabled()
  })

  test('retention offers 30 / 90 / 365 / forever options', async () => {
    vi.mocked(client.getAppPref).mockResolvedValue(null)
    render(<RunHistoryRow />)

    const select = await find()
    const options = (await openSelect(userEvent.setup(), select)).getAllByRole('option').map((o) => o.textContent)
    expect(options).toEqual(['30 days', '90 days', '1 year', 'Forever'])
  })

  test('"forever" retention persists the literal string "forever"', async () => {
    vi.mocked(client.getAppPref).mockResolvedValue(null)
    vi.mocked(client.setAppPref).mockResolvedValue(undefined)
    const user = userEvent.setup()
    render(<RunHistoryRow />)

    const select = await find()
    await chooseOption(user, select, 'Forever')

    await waitFor(() => {
      expect(client.setAppPref).toHaveBeenCalledWith('run_history_retention_days', 'forever')
    })
  })

  test('says when runs are removed and that favorites are kept, without jargon', async () => {
    vi.mocked(client.getAppPref).mockResolvedValue(null)
    render(<RunHistoryRow />)
    expect(await find()).toHaveAccessibleDescription(
      'Older runs are removed when BlockFlow starts. Favorites are always kept.')
    expect(document.body).not.toHaveTextContent(/prun/i)
  })
})
