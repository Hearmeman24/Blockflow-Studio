'use client'

/**
 * Settings → Costs: "MCP budget". Optional US dollar limits per hour, day and
 * month on generations started through MCP (not runs started in the app).
 * Next to each saved limit: how much is spent, what is left and when it
 * resets, in the server's time zone. Empty means no limit; 0 blocks all MCP
 * generations.
 */
import { useId, useState } from 'react'
import { toast } from 'sonner'

import { AlertPanel } from '@/components/alert-panel'
import { Button } from '@/components/ui/button'
import { FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { Skeleton } from '@/components/ui/skeleton'
import { useMutation } from '@/lib/mutation'
import { useResource } from '@/lib/resource'
import {
  formatReset,
  formatUsd,
  getMcpBudget,
  limitStatus,
  limitText,
  parseLimit,
  PERIODS,
  putMcpBudget,
  spentPercent,
  type BudgetSnapshot,
  type Limits,
  type LimitStatus,
  type Period,
} from '@/lib/settings/mcp-budget'

import { SettingsGroup, SettingsLoadError, SettingsPanel, SettingsRow } from './settings-ui'

type Draft = Record<Period, string>
type FieldErrors = Partial<Record<Period, string>>

const PERIOD_LABEL: Record<Period, string> = {
  hour: 'Per hour',
  day: 'Per day',
  month: 'Per month',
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

function statusText(status: LimitStatus): string | null {
  switch (status.kind) {
    case 'no_limit':
      return 'No limit'
    case 'blocks_all':
      // A limit of 0 still blocks after the reset, so no reset time is shown.
      return 'Blocks all MCP generations.'
    case 'spending': {
      const { remaining_usd, limit_usd, resets_at } = status.spend
      return `${formatUsd(remaining_usd)} left of ${formatUsd(limit_usd)}. Resets ${formatReset(resets_at)}.`
    }
    case 'unknown':
      return null
  }
}

function BudgetRow({
  period, status, value, error, disabled, onChange,
}: {
  period: Period
  /** The saved limit's status, not what is being typed. */
  status: LimitStatus
  value: string
  error: string | undefined
  disabled: boolean
  onChange: (value: string) => void
}) {
  const id = useId()
  const nameId = `${id}-name`
  const unitId = `${id}-unit`
  const helpId = `${id}-help`
  const errorId = `${id}-error`
  const help = statusText(status)
  const spent = status.kind === 'spending' ? spentPercent(status.spend) : null
  const describedBy = [help ? helpId : null, error ? errorId : null].filter(Boolean).join(' ') || undefined
  return (
    <SettingsRow
      title={PERIOD_LABEL[period]}
      titleId={nameId}
      htmlFor={id}
      help={help}
      helpId={helpId}
      details={spent !== null && (
        // The shared Progress does not pass its value on, so the state is set here.
        <Progress
          value={spent}
          aria-label={`${PERIOD_LABEL[period]} limit spent`}
          aria-valuenow={spent}
          aria-valuetext={`${spent}% spent`}
        />
      )}
      control={(
        <>
          <span id={unitId} className="text-muted-foreground">USD</span>
          <Input
            id={id}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={value}
            disabled={disabled}
            aria-labelledby={`${nameId} ${unitId}`}
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy}
            onChange={(e) => onChange(e.target.value)}
            className="w-28"
          />
        </>
      )}
    >
      {error && <FieldError id={errorId}>{error}</FieldError>}
    </SettingsRow>
  )
}

export function McpBudgetSetting() {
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

  const body = () => {
    switch (load.kind) {
      case 'loading':
        return (
          <SettingsPanel data-testid="mcp-budget-loading" loading="Loading the MCP budget…">
            {PERIODS.map((p) => (
              <SettingsRow
                key={p}
                title={PERIOD_LABEL[p]}
                details={<Skeleton className="h-5 w-48 max-w-full" />}
                control={<Skeleton className="h-9 w-28" />}
              />
            ))}
            <SettingsRow><Skeleton className="h-9 w-24" /></SettingsRow>
          </SettingsPanel>
        )
      case 'error':
        return <SettingsLoadError title="Could not load the MCP budget" message={load.message} onRetry={retry} />
      case 'ready':
        return (
          <form
            className="flex flex-col gap-3"
            noValidate
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <BudgetNotice snap={load.data} />
            <SettingsPanel>
              {PERIODS.map((p) => (
                <BudgetRow
                  key={p}
                  period={p}
                  status={limitStatus(load.data, p)}
                  value={values[p]}
                  error={fieldErrors[p]}
                  disabled={save.pending}
                  onChange={(text) => edit(p, text)}
                />
              ))}
              <SettingsRow>
                {save.state.kind === 'error' && <FieldError>{save.state.message}</FieldError>}
                <div className="flex">
                  <Button type="submit" variant="outline" disabled={!canSave}>
                    {save.pending ? 'Saving…' : 'Save limits'}
                  </Button>
                </div>
              </SettingsRow>
            </SettingsPanel>
          </form>
        )
    }
  }

  return (
    <SettingsGroup
      title="MCP budget"
      help={corrupt
        ? 'Limits only generations started through MCP.'
        : 'Limits only generations started through MCP. Leave empty for no limit. 0 blocks them all.'}
    >
      {body()}
    </SettingsGroup>
  )
}

/** Why the limits or the spending can't be shown, when one of them can't. */
function BudgetNotice({ snap }: { snap: BudgetSnapshot }) {
  if (snap.kind === 'corrupt') {
    return (
      <AlertPanel variant="error" title="The saved limits could not be read" className="text-sm">
        <p>{snap.message}</p>
        <p>MCP generations are blocked until you save new limits. A field left empty is saved as no limit.</p>
      </AlertPanel>
    )
  }
  switch (snap.spending.kind) {
    case 'unavailable':
      return (
        <AlertPanel variant="warning" title="Spending couldn't be read" className="text-sm">
          <p>{snap.spending.message ?? 'Your limits are saved, but what is left is not shown.'}</p>
        </AlertPanel>
      )
    case 'not_set':
    case 'periods':
      return null
  }
}
