'use client'

/**
 * Settings → App: "MCP budget". Optional US dollar limits per hour, day and
 * month on generations started through MCP (not runs started in the app).
 * Next to each limit: what is left and when it resets, in the server's time
 * zone. Empty means no limit; 0 blocks all MCP generations.
 */
import { useId, useState } from 'react'
import { toast } from 'sonner'

import { AlertPanel } from '@/components/alert-panel'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { useMutation } from '@/lib/mutation'
import { useResource } from '@/lib/resource'
import {
  formatReset,
  formatUsd,
  getMcpBudget,
  limitText,
  parseLimit,
  PERIODS,
  putMcpBudget,
  type BudgetSnapshot,
  type Limits,
  type Period,
  type PeriodSpend,
  type Spending,
} from '@/lib/settings/mcp-budget'

type Draft = Record<Period, string>
type FieldErrors = Partial<Record<Period, string>>

const PERIOD_LABEL: Record<Period, string> = {
  hour: 'Per hour (USD)',
  day: 'Per day (USD)',
  month: 'Per month (USD)',
}

const EMPTY_DRAFT: Draft = { hour: '', day: '', month: '' }

function savedDraft(snap: BudgetSnapshot): Draft {
  if (snap.kind === 'corrupt') return EMPTY_DRAFT
  return { hour: limitText(snap.limits.hour), day: limitText(snap.limits.day), month: limitText(snap.limits.month) }
}

/** Parse every field; either all limits or the message for each bad field. */
function parseDraft(draft: Draft): { kind: 'ok'; limits: Limits } | { kind: 'invalid'; errors: FieldErrors } {
  const limits: Limits = { hour: null, day: null, month: null }
  const errors: FieldErrors = {}
  for (const p of PERIODS) {
    const parsed = parseLimit(draft[p])
    switch (parsed.kind) {
      case 'empty': break
      case 'value': limits[p] = parsed.value; break
      case 'invalid': errors[p] = parsed.message; break
    }
  }
  return Object.keys(errors).length > 0 ? { kind: 'invalid', errors } : { kind: 'ok', limits }
}

function spendText(spend: PeriodSpend): string {
  // A limit of 0 still blocks after the reset, so no reset time is shown.
  if (spend.limit_usd === 0) return 'Blocks all MCP generations.'
  return `${formatUsd(spend.remaining_usd)} left of ${formatUsd(spend.limit_usd)}. Resets ${formatReset(spend.resets_at)}.`
}

function spendHint(spending: Spending, period: Period): React.ReactNode {
  switch (spending.kind) {
    case 'periods': {
      const spend = spending.periods[period]
      return spend ? spendText(spend) : null
    }
    case 'not_set':
    case 'unavailable':
      return null
  }
}

function BudgetField({
  period, value, error, hint, disabled, onChange,
}: {
  period: Period
  value: string
  error: string | undefined
  hint: React.ReactNode
  disabled: boolean
  onChange: (value: string) => void
}) {
  const id = useId()
  const hintId = `${id}-hint`
  const errorId = `${id}-error`
  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ') || undefined
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id}>{PERIOD_LABEL[period]}</Label>
      <Input
        id={id}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        value={value}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        onChange={(e) => onChange(e.target.value)}
      />
      {hint && <p id={hintId} className="text-xs text-muted-foreground">{hint}</p>}
      {error && <p id={errorId} className="text-xs text-destructive">{error}</p>}
    </div>
  )
}

export function McpBudgetSetting() {
  const headingId = useId()
  const { resource: load, retry, setData } = useResource(() => getMcpBudget(), [])
  // What the user typed; null follows the saved limits.
  const [draft, setDraft] = useState<Draft | null>(null)
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const save = useMutation((limits: Limits) => putMcpBudget(limits))

  const saved = load.kind === 'ready' ? savedDraft(load.data) : EMPTY_DRAFT
  const values = draft ?? saved
  const corrupt = load.kind === 'ready' && load.data.kind === 'corrupt'
  const dirty = PERIODS.some((p) => values[p].trim() !== saved[p])
  const canSave = load.kind === 'ready' && !save.pending && (dirty || corrupt)

  const edit = (period: Period, text: string) => {
    setDraft({ ...values, [period]: text })
    setFieldErrors((prev) => ({ ...prev, [period]: undefined }))
    save.reset()
  }

  const submit = async () => {
    if (!canSave) return
    const parsed = parseDraft(values)
    if (parsed.kind === 'invalid') {
      setFieldErrors(parsed.errors)
      return
    }
    const result = await save.run(parsed.limits)
    if (result.status !== 'done') return
    setData(() => result.value)
    setDraft(null)
    setFieldErrors({})
    toast.success('MCP budget saved.')
  }

  const snap = load.kind === 'ready' ? load.data : null
  const spending: Spending = snap?.kind === 'ready' ? snap.spending : { kind: 'not_set' }

  return (
    <section className="space-y-3" aria-labelledby={headingId}>
      <h2 id={headingId} className="text-base font-semibold">MCP budget</h2>
      <p className="text-xs text-muted-foreground">
        This counts and limits only generations started through MCP, not runs started in the app.
        {!corrupt && ' Empty means no limit. 0 blocks all MCP generations.'}
      </p>

      {load.kind === 'loading' && (
        <div data-testid="mcp-budget-loading" aria-busy="true" className="grid gap-4 sm:grid-cols-3">
          <span className="sr-only">Loading the MCP budget…</span>
          {PERIODS.map((p) => (
            <div key={p} className="space-y-1.5">
              <Skeleton className="h-3.5 w-28" />
              <Skeleton className="h-9 w-full" />
            </div>
          ))}
        </div>
      )}

      {load.kind === 'error' && (
        <AlertPanel variant="error" title="Could not load the MCP budget">
          <p>{load.message}</p>
          <Button type="button" size="sm" variant="outline" className="mt-2" onClick={retry}>
            Retry
          </Button>
        </AlertPanel>
      )}

      {load.kind === 'ready' && (
        <form
          className="space-y-3"
          noValidate
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          {snap?.kind === 'corrupt' && (
            <AlertPanel variant="error" title="The saved limits could not be read">
              <p>{snap.message}</p>
              <p>MCP generations are blocked until you save new limits. A field left empty is saved as no limit.</p>
            </AlertPanel>
          )}
          {spending.kind === 'unavailable' && (
            <AlertPanel variant="warning" title="Spending couldn't be read">
              <p>{spending.message ?? 'Your limits are saved, but what is left is not shown.'}</p>
            </AlertPanel>
          )}
          <div className="grid gap-4 sm:grid-cols-3">
            {PERIODS.map((p) => (
              <BudgetField
                key={p}
                period={p}
                value={values[p]}
                error={fieldErrors[p]}
                hint={spendHint(spending, p)}
                disabled={save.pending}
                onChange={(text) => edit(p, text)}
              />
            ))}
          </div>
          {save.state.kind === 'error' && (
            <p role="alert" className="text-xs text-destructive">{save.state.message}</p>
          )}
          <Button type="submit" size="sm" variant="outline" disabled={!canSave}>
            {save.pending ? 'Saving…' : 'Save'}
          </Button>
        </form>
      )}
    </section>
  )
}
