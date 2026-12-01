import { afterEach, describe, expect, test, vi } from 'vitest'

import {
  formatReset, formatUsd, getMcpBudget, limitStatus, parseLimit, putMcpBudget, spentPercent,
  type BudgetSnapshot, type Spending,
} from './mcp-budget'

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}
afterEach(() => vi.unstubAllGlobals())

describe('parseLimit', () => {
  test.each([
    ['', { kind: 'empty' }],
    ['   ', { kind: 'empty' }],
    ['0', { kind: 'value', value: 0 }],
    ['5', { kind: 'value', value: 5 }],
    [' 0.5 ', { kind: 'value', value: 0.5 }],
    ['.5', { kind: 'value', value: 0.5 }],
  ])('%j is accepted', (text, expected) => {
    expect(parseLimit(text)).toEqual(expected)
  })

  test.each(['-1', '-0.5', 'abc', '1e3', '5,5', '$5', '1.', 'NaN', 'Infinity', '1 2'])('%j is refused', (text) => {
    expect(parseLimit(text).kind).toBe('invalid')
  })

  test('a negative number says so', () => {
    expect(parseLimit('-3')).toEqual({ kind: 'invalid', message: 'A limit cannot be negative.' })
  })
})

describe('formatReset', () => {
  test('shows the server wall time with its offset, not the browser time zone', () => {
    expect(formatReset('2026-12-02T00:00:00+02:00')).toBe('2 Dec 2026, 00:00 (UTC+02:00)')
    expect(formatReset('2026-12-01T09:00:00-05:00')).toBe('1 Dec 2026, 09:00 (UTC-05:00)')
    expect(formatReset('2026-12-01T09:00:00Z')).toBe('1 Dec 2026, 09:00 (UTC)')
  })
  test('an unreadable value is shown as it came', () => {
    expect(formatReset('soon')).toBe('soon')
  })
})

test('formatUsd keeps cents and small amounts', () => {
  expect(formatUsd(5)).toBe('$5.00')
  expect(formatUsd(1.25)).toBe('$1.25')
  expect(formatUsd(0.005)).toBe('$0.005')
})

describe('client', () => {
  test('GET with no limits', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({
      ok: true, limits: { hour: null, day: null, month: null }, mcp_budget: 'not_set',
    })))
    expect(await getMcpBudget()).toEqual({
      kind: 'ready', limits: { hour: null, day: null, month: null }, spending: { kind: 'not_set' },
    })
  })

  test('GET 503 with limits keeps them and the message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({
      ok: false, kind: 'budget_unavailable', error: 'no spend', limits: { hour: null, day: 5, month: null },
    }, 503)))
    expect(await getMcpBudget()).toEqual({
      kind: 'ready', limits: { hour: null, day: 5, month: null }, spending: { kind: 'unavailable', message: 'no spend' },
    })
  })

  test('GET 503 with limits null is a corrupt setting', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({
      ok: false, kind: 'budget_unavailable', error: 'bad json', limits: null,
    }, 503)))
    expect(await getMcpBudget()).toEqual({ kind: 'corrupt', message: 'bad json' })
  })

  test('GET with a body that is not the contract throws', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>', { status: 502 })))
    await expect(getMcpBudget()).rejects.toThrow('HTTP 502')
  })

  test('PUT sends all three keys and throws the server error', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ ok: false, kind: 'validation', error: 'day must be >= 0' }, 422))
    vi.stubGlobal('fetch', fetchMock)
    await expect(putMcpBudget({ hour: null, day: 0, month: 2.5 })).rejects.toThrow('day must be >= 0')
    expect(fetchMock).toHaveBeenCalledWith('/api/mcp/budget', expect.objectContaining({ method: 'PUT' }))
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ limits: { hour: null, day: 0, month: 2.5 } })
  })

  test('PUT returning unavailable spending is kept', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({
      ok: true, limits: { hour: 1, day: null, month: null }, mcp_budget: 'unavailable',
    })))
    expect(await putMcpBudget({ hour: 1, day: null, month: null })).toEqual({
      kind: 'ready', limits: { hour: 1, day: null, month: null }, spending: { kind: 'unavailable', message: null },
    })
  })
})

describe('limitStatus', () => {
  const spend = (limit_usd: number, spent_usd: number) =>
    ({ limit_usd, spent_usd, remaining_usd: Math.max(0, limit_usd - spent_usd), resets_at: '2026-12-02T00:00:00Z' })
  const ready = (day: number | null, spending: Spending): BudgetSnapshot =>
    ({ kind: 'ready', limits: { hour: null, day, month: null }, spending })

  test('every saved state', () => {
    const day = spend(5, 1)
    expect(limitStatus(ready(null, { kind: 'not_set' }), 'day')).toEqual({ kind: 'no_limit' })
    expect(limitStatus(ready(5, { kind: 'periods', periods: { day } }), 'day')).toEqual({ kind: 'spending', spend: day })
    expect(limitStatus(ready(5, { kind: 'periods', periods: {} }), 'day')).toEqual({ kind: 'unknown' })
    expect(limitStatus(ready(5, { kind: 'unavailable', message: null }), 'day')).toEqual({ kind: 'unknown' })
    expect(limitStatus(ready(null, { kind: 'unavailable', message: null }), 'day')).toEqual({ kind: 'no_limit' })
    expect(limitStatus({ kind: 'corrupt', message: 'x' }, 'day')).toEqual({ kind: 'unknown' })
  })

  test('0 blocks everything, whether or not spending could be read', () => {
    expect(limitStatus(ready(0, { kind: 'periods', periods: { day: spend(0, 0) } }), 'day')).toEqual({ kind: 'blocks_all' })
    expect(limitStatus(ready(0, { kind: 'unavailable', message: null }), 'day')).toEqual({ kind: 'blocks_all' })
  })

  test.each([[0, 0], [1.25, 25], [5, 100], [9, 100], [-1, 0]])('spent %d of 5 is %d%%', (spent, percent) => {
    expect(spentPercent(spend(5, spent))).toBe(percent)
  })
})
