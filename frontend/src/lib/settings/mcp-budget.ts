/**
 * Client for the MCP budget routes (`GET` and `PUT /api/mcp/budget`).
 *
 * Three optional US dollar limits (hour, day, month) on generations started
 * through MCP. Empty (null) is no limit; 0 blocks every MCP generation.
 */

export const MCP_BUDGET_URL = '/api/mcp/budget'

export const PERIODS = ['hour', 'day', 'month'] as const
export type Period = (typeof PERIODS)[number]

export type Limits = Record<Period, number | null>

export type PeriodSpend = {
  limit_usd: number
  spent_usd: number
  remaining_usd: number
  /** ISO 8601 in the server's time zone. */
  resets_at: string
}

export type Spending =
  | { kind: 'not_set' }
  /** Limits are saved but spending could not be read; `message` is the cause when the server gave one. */
  | { kind: 'unavailable'; message: string | null }
  | { kind: 'periods'; periods: Partial<Record<Period, PeriodSpend>> }

export type BudgetSnapshot =
  | { kind: 'ready'; limits: Limits; spending: Spending }
  /** The saved setting is corrupt: MCP generations are blocked until new limits are saved. */
  | { kind: 'corrupt'; message: string }

/** What a period's saved limit means right now. */
export type LimitStatus =
  | { kind: 'no_limit' }
  | { kind: 'blocks_all' }
  | { kind: 'spending'; spend: PeriodSpend }
  /** The limit or what was spent could not be read; the panel says why. */
  | { kind: 'unknown' }

export function limitStatus(snap: BudgetSnapshot, period: Period): LimitStatus {
  if (snap.kind === 'corrupt') return { kind: 'unknown' }
  const limit = snap.limits[period]
  if (limit === null) return { kind: 'no_limit' }
  if (limit === 0) return { kind: 'blocks_all' }
  switch (snap.spending.kind) {
    case 'periods': {
      const spend = snap.spending.periods[period]
      return spend ? { kind: 'spending', spend } : { kind: 'unknown' }
    }
    case 'not_set':
    case 'unavailable':
      return { kind: 'unknown' }
  }
}

/** The share of a limit above 0 that is spent, as a whole percentage from 0 to 100. */
export function spentPercent(spend: PeriodSpend): number {
  return Math.round(Math.min(100, Math.max(0, (spend.spent_usd / spend.limit_usd) * 100)))
}

type Body = {
  ok?: boolean
  error?: string
  limits?: Limits | null
  mcp_budget?: unknown
}

async function readBody(res: Response): Promise<Body | null> {
  try {
    const body: unknown = await res.json()
    return body !== null && typeof body === 'object' ? (body as Body) : null
  } catch {
    return null
  }
}

function failure(res: Response, body: Body | null): Error {
  return new Error(typeof body?.error === 'string' && body.error ? body.error : `HTTP ${res.status}`)
}

function isLimits(value: unknown): value is Limits {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return PERIODS.every((p) => record[p] === null || (typeof record[p] === 'number' && Number.isFinite(record[p])))
}

function toSpending(raw: unknown): Spending | null {
  if (raw === 'not_set') return { kind: 'not_set' }
  if (raw === 'unavailable') return { kind: 'unavailable', message: null }
  if (raw === null || typeof raw !== 'object') return null
  const periods: Partial<Record<Period, PeriodSpend>> = {}
  for (const p of PERIODS) {
    const entry = (raw as Record<string, unknown>)[p]
    if (entry === undefined) continue
    const e = entry as Partial<PeriodSpend> | null
    if (
      !e || typeof e.limit_usd !== 'number' || typeof e.spent_usd !== 'number'
      || typeof e.remaining_usd !== 'number' || typeof e.resets_at !== 'string'
    ) return null
    periods[p] = { limit_usd: e.limit_usd, spent_usd: e.spent_usd, remaining_usd: e.remaining_usd, resets_at: e.resets_at }
  }
  return { kind: 'periods', periods }
}

function snapshot(res: Response, body: Body | null): BudgetSnapshot {
  // 503 from either route: the setting or the spending could not be read.
  if (res.status === 503 && body && body.limits === null) {
    return { kind: 'corrupt', message: body.error || 'The saved MCP budget could not be read.' }
  }
  if (res.status === 503 && body && isLimits(body.limits)) {
    return { kind: 'ready', limits: body.limits, spending: { kind: 'unavailable', message: body.error ?? null } }
  }
  const spending = res.ok && body ? toSpending(body.mcp_budget) : null
  if (!res.ok || !body || !isLimits(body.limits) || !spending) throw failure(res, body)
  return { kind: 'ready', limits: body.limits, spending }
}

export async function getMcpBudget(): Promise<BudgetSnapshot> {
  const res = await fetch(MCP_BUDGET_URL)
  return snapshot(res, await readBody(res))
}

/** Save all three limits. Throws the server's message when nothing was saved. */
export async function putMcpBudget(limits: Limits): Promise<BudgetSnapshot> {
  const res = await fetch(MCP_BUDGET_URL, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ limits }),
  })
  const body = await readBody(res)
  if (!res.ok) throw failure(res, body)
  return snapshot(res, body)
}

export type ParsedLimit =
  | { kind: 'empty' }
  | { kind: 'value'; value: number }
  | { kind: 'invalid'; message: string }

const AMOUNT = /^(\d+(\.\d+)?|\.\d+)$/

/** Empty text is "no limit"; anything else must be a number of 0 or more. Invalid text is never treated as empty. */
export function parseLimit(text: string): ParsedLimit {
  const t = text.trim()
  if (t === '') return { kind: 'empty' }
  if (/^-\s*(\d+(\.\d+)?|\.\d+)$/.test(t)) return { kind: 'invalid', message: 'A limit cannot be negative.' }
  const value = AMOUNT.test(t) ? Number(t) : NaN
  if (!Number.isFinite(value)) return { kind: 'invalid', message: 'Enter a number, like 5 or 0.5.' }
  return { kind: 'value', value }
}

export function limitText(limit: number | null): string {
  return limit === null ? '' : String(limit)
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 })
export function formatUsd(amount: number): string {
  return usd.format(amount)
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * A reset time as the server wrote it: its own date and clock with its UTC
 * offset, never converted to the browser's time zone.
 */
export function formatReset(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.exec(iso)
  if (!m) return iso
  const [, year, month, day, hour, minute, zone] = m
  const offset = zone === 'Z' ? 'UTC' : `UTC${zone.slice(0, 3)}:${zone.slice(-2)}`
  return `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}, ${hour}:${minute} (${offset})`
}
