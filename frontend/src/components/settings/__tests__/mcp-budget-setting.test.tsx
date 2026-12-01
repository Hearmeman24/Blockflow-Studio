import { afterEach, describe, expect, test, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { McpBudgetSetting } from '../mcp-budget-setting'

const NONE = { hour: null, day: null, month: null }
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const notSet = () => json({ ok: true, limits: NONE, mcp_budget: 'not_set' })
const day5 = () => json({
  ok: true,
  limits: { hour: null, day: 5, month: null },
  mcp_budget: { day: { limit_usd: 5, spent_usd: 1.25, remaining_usd: 3.75, resets_at: '2026-12-02T00:00:00+02:00' } },
})

function stub(...responses: (Response | Error)[]) {
  const fetchMock = vi.fn()
  for (const r of responses) {
    if (r instanceof Error) fetchMock.mockRejectedValueOnce(r)
    else fetchMock.mockResolvedValueOnce(r)
  }
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
const field = (name: RegExp | string) => screen.findByRole('textbox', { name })
const putBody = (fetchMock: ReturnType<typeof vi.fn>) => {
  const call = fetchMock.mock.calls.find((c) => c[1]?.method === 'PUT')
  return call ? JSON.parse(call[1].body) : undefined
}

afterEach(() => vi.unstubAllGlobals())

describe('McpBudgetSetting', () => {
  test('not set: three empty fields, says empty means no limit, 0 blocks, and MCP only', async () => {
    stub(notSet())
    render(<McpBudgetSetting />)
    for (const name of [/per hour/i, /per day/i, /per month/i]) expect(await field(name)).toHaveValue('')
    const section = screen.getByRole('region', { name: 'MCP budget' })
    expect(section).toHaveTextContent(/only generations started through MCP/i)
    expect(section).toHaveTextContent(/leave empty for no limit/i)
    expect(section).toHaveTextContent(/0 blocks them all/i)
    expect(screen.getAllByText('No limit')).toHaveLength(3)
    expect(screen.queryByText(/\bleft\b/i)).toBeNull()
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.getByRole('button', { name: 'Save limits' })).toBeDisabled()
  })

  test('set: shows the limit, what is left and the reset in server time next to the field', async () => {
    stub(day5())
    render(<McpBudgetSetting />)
    const day = await field(/per day/i)
    expect(day).toHaveValue('5')
    const hint = document.getElementById(day.getAttribute('aria-describedby')!.split(' ')[0])!
    expect(hint).toHaveTextContent('$3.75 left of $5.00')
    expect(hint).toHaveTextContent('Resets 2 Dec 2026, 00:00 (UTC+02:00)')
    expect(await field(/per hour/i)).toHaveValue('')
    expect(screen.getAllByText(/left of/i)).toHaveLength(1)
    // The other two periods have no limit, and no bar.
    expect(screen.getAllByText('No limit')).toHaveLength(2)
    const bar = screen.getByRole('progressbar', { name: 'Per day limit spent' })
    expect(bar).toHaveAttribute('aria-valuenow', '25')
    expect(bar).toHaveAttribute('aria-valuetext', '25% spent')
  })

  test('0 is a limit that blocks everything', async () => {
    stub(json({
      ok: true, limits: { hour: 0, day: null, month: null },
      mcp_budget: { hour: { limit_usd: 0, spent_usd: 0, remaining_usd: 0, resets_at: '2026-12-01T10:00:00+02:00' } },
    }))
    render(<McpBudgetSetting />)
    expect(await field(/per hour/i)).toHaveValue('0')
    expect(screen.getByText('Blocks all MCP generations.')).toBeInTheDocument()
    expect(screen.queryByText(/resets/i)).toBeNull()
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.getAllByText('No limit')).toHaveLength(2)
  })

  test('saves exactly the typed limits, decimals included, and shows what the server returned', async () => {
    const fetchMock = stub(notSet(), day5())
    const user = userEvent.setup()
    render(<McpBudgetSetting />)
    await user.type(await field(/per day/i), '5')
    await user.type(screen.getByRole('textbox', { name: /per month/i }), '0.5')
    await user.click(screen.getByRole('button', { name: 'Save limits' }))
    await waitFor(() => expect(putBody(fetchMock)).toEqual({ limits: { hour: null, day: 5, month: 0.5 } }))
    // Shows the server's answer, not the typed text.
    expect(await screen.findByText(/\$3\.75 left of \$5\.00/)).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: /per month/i })).toHaveValue('')
  })

  test('clearing a limit saves null for it', async () => {
    const fetchMock = stub(day5(), json({ ok: true, limits: NONE, mcp_budget: 'not_set' }))
    const user = userEvent.setup()
    render(<McpBudgetSetting />)
    await user.clear(await field(/per day/i))
    await user.click(screen.getByRole('button', { name: 'Save limits' }))
    await waitFor(() => expect(putBody(fetchMock)).toEqual({ limits: NONE }))
    await waitFor(() => expect(screen.queryByText(/left of/i)).toBeNull())
  })

  test.each([
    ['-1', /cannot be negative/i],
    ['abc', /enter a number/i],
    ['1e3', /enter a number/i],
  ])('invalid input %j is refused at the field and nothing is sent', async (text, message) => {
    const fetchMock = stub(notSet())
    const user = userEvent.setup()
    render(<McpBudgetSetting />)
    const hour = await field(/per hour/i)
    await user.type(hour, text)
    await user.click(screen.getByRole('button', { name: 'Save limits' }))
    expect(hour).toBeInvalid()
    const errorId = hour.getAttribute('aria-describedby')!.split(' ').find((id) => document.getElementById(id)?.textContent?.match(message))
    expect(errorId).toBeTruthy()
    expect(hour).toHaveValue(text)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    // Fixing the text clears the message.
    await user.clear(hour)
    await user.type(hour, '2')
    expect(hour).toBeValid()
  })

  test('a valid field is still saved only when every field is valid', async () => {
    const fetchMock = stub(notSet())
    const user = userEvent.setup()
    render(<McpBudgetSetting />)
    await user.type(await field(/per day/i), '4')
    await user.type(screen.getByRole('textbox', { name: /per hour/i }), 'x')
    await user.click(screen.getByRole('button', { name: 'Save limits' }))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test('loading keeps the layout with skeletons and no fields', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    render(<McpBudgetSetting />)
    expect(screen.getByTestId('mcp-budget-loading')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'MCP budget' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  test('read error shows the real error and Retry recovers', async () => {
    stub(json({ detail: 'x' }, 500), notSet())
    const user = userEvent.setup()
    render(<McpBudgetSetting />)
    expect(await screen.findByText('HTTP 500')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await field(/per day/i)).toBeInTheDocument()
  })

  test('corrupt setting: blocked message, empty fields not presented as no limits, can save new limits', async () => {
    const fetchMock = stub(
      json({ ok: false, kind: 'budget_unavailable', error: 'saved value is not JSON', limits: null }, 503),
      day5(),
    )
    const user = userEvent.setup()
    render(<McpBudgetSetting />)
    expect(await screen.findByText(/saved value is not JSON/)).toBeInTheDocument()
    expect(screen.getByText(/MCP generations are blocked until you save new limits/i)).toBeInTheDocument()
    expect(screen.getByText(/left empty is saved as no limit/i)).toBeInTheDocument()
    expect(screen.queryByText(/leave empty for no limit/i)).toBeNull()
    expect(screen.queryByText('No limit')).toBeNull()
    expect(screen.queryByRole('progressbar')).toBeNull()
    const save = screen.getByRole('button', { name: 'Save limits' })
    expect(save).toBeEnabled()
    await user.type(screen.getByRole('textbox', { name: /per day/i }), '5')
    await user.click(save)
    await waitFor(() => expect(putBody(fetchMock)).toEqual({ limits: { hour: null, day: 5, month: null } }))
    await waitFor(() => expect(screen.queryByText(/blocked until you save/i)).toBeNull())
  })

  test('spending unreadable: limits stay editable and the cause is shown once', async () => {
    stub(json({ ok: false, kind: 'budget_unavailable', error: 'spend read failed', limits: { hour: null, day: 5, month: null } }, 503))
    render(<McpBudgetSetting />)
    expect(await field(/per day/i)).toHaveValue('5')
    expect(screen.getByText(/spend read failed/)).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: /per day/i })).toBeEnabled()
    expect(screen.queryByText(/left of/i)).toBeNull()
    expect(screen.queryByRole('progressbar')).toBeNull()
    // Only the periods really without a limit say so.
    expect(screen.getAllByText('No limit')).toHaveLength(2)
  })

  test('saved but spending unavailable is shown after the save', async () => {
    stub(notSet(), json({ ok: true, limits: { hour: 1, day: null, month: null }, mcp_budget: 'unavailable' }))
    const user = userEvent.setup()
    render(<McpBudgetSetting />)
    await user.type(await field(/per hour/i), '1')
    await user.click(screen.getByRole('button', { name: 'Save limits' }))
    expect(await screen.findByText(/couldn.t be read/i)).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: /per hour/i })).toHaveValue('1')
  })

  test('a failed save keeps what was typed and shows the real error', async () => {
    stub(notSet(), json({ ok: false, kind: 'budget_unavailable', error: 'disk is full' }, 503))
    const user = userEvent.setup()
    render(<McpBudgetSetting />)
    await user.type(await field(/per day/i), '7')
    await user.click(screen.getByRole('button', { name: 'Save limits' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('disk is full')
    expect(screen.getByRole('textbox', { name: /per day/i })).toHaveValue('7')
    expect(screen.getByRole('button', { name: 'Save limits' })).toBeEnabled()
  })

  test('a server validation error is shown as is', async () => {
    stub(notSet(), json({ ok: false, kind: 'validation', error: 'day must be a number >= 0' }, 422))
    const user = userEvent.setup()
    render(<McpBudgetSetting />)
    await user.type(await field(/per day/i), '7')
    await user.click(screen.getByRole('button', { name: 'Save limits' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('day must be a number >= 0')
  })

  test('each period has its own labelled field', async () => {
    stub(notSet())
    render(<McpBudgetSetting />)
    await field(/per hour/i)
    expect(within(screen.getByRole('region', { name: 'MCP budget' })).getAllByRole('textbox')).toHaveLength(3)
  })

  test('spending over the limit: the bar stops at 100%', async () => {
    stub(json({
      ok: true, limits: { hour: 2, day: null, month: null },
      mcp_budget: { hour: { limit_usd: 2, spent_usd: 5, remaining_usd: 0, resets_at: '2026-12-01T10:00:00+02:00' } },
    }))
    render(<McpBudgetSetting />)
    expect(await screen.findByRole('progressbar', { name: 'Per hour limit spent' })).toHaveAttribute('aria-valuenow', '100')
    expect(screen.getByText(/\$0\.00 left of \$2\.00/)).toBeInTheDocument()
  })

  test('what is left follows the saved limit, not what is being typed', async () => {
    stub(day5())
    const user = userEvent.setup()
    render(<McpBudgetSetting />)
    const day = await field(/per day/i)
    await user.clear(day)
    await user.type(day, '0')
    expect(screen.getByText(/\$3\.75 left of \$5\.00/)).toBeInTheDocument()
    expect(screen.queryByText('Blocks all MCP generations.')).toBeNull()
  })

  test('each field is named in US dollars', async () => {
    stub(notSet())
    render(<McpBudgetSetting />)
    for (const name of ['Per hour USD', 'Per day USD', 'Per month USD']) expect(await field(name)).toBeInTheDocument()
  })
})
