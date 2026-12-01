'use client'

import { useId, useState } from 'react'

import { FieldError } from '@/components/ui/field'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { useMutation } from '@/lib/mutation'
import { useResource } from '@/lib/resource'
import { getAppPref, setAppPref } from '@/lib/settings/client'
import { cn } from '@/lib/utils'

import { ROW_SELECT_WIDTH, SettingsLoadError, SettingsRow } from './settings-ui'

const RETENTION_PREF = 'run_history_retention_days'

const RETENTION_OPTIONS = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
  { value: 'forever', label: 'Forever' },
] as const

type RetentionOption = (typeof RETENTION_OPTIONS)[number]['value']

function toRetention(value: string | null): RetentionOption {
  return RETENTION_OPTIONS.find((option) => option.value === value)?.value ?? '90'
}

/** How long runs are kept. Saved as soon as it is chosen. */
export function RunHistoryRow() {
  const selectId = useId()
  const helpId = useId()
  // The stored retention; `choice` is the value being saved, shown until the
  // save settles. A failed save shows the stored value again.
  const { resource: load, retry, setData } = useResource(async () => toRetention(await getAppPref(RETENTION_PREF)), [])
  const [choice, setChoice] = useState<RetentionOption | null>(null)
  const save = useMutation(
    async (value: RetentionOption) => {
      try {
        await setAppPref(RETENTION_PREF, value)
        setData(() => value)
      } finally {
        setChoice(null)
      }
    },
    { message: () => 'Could not save this setting. Try again.' },
  )

  const change = (value: RetentionOption) => {
    if (save.pending) return
    setChoice(value)
    void save.run(value)
  }

  const control = () => {
    switch (load.kind) {
      case 'loading':
        return <Skeleton data-testid="retention-loading" className={cn('h-9', ROW_SELECT_WIDTH)} />
      case 'error':
        return null
      case 'ready':
        return (
          <Select
            value={choice ?? load.data}
            disabled={save.pending}
            onValueChange={(value) => change(toRetention(value))}
          >
            <SelectTrigger id={selectId} aria-describedby={helpId} className={ROW_SELECT_WIDTH}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {RETENTION_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        )
    }
  }

  return (
    <SettingsRow
      title="Keep run history"
      htmlFor={load.kind === 'ready' ? selectId : undefined}
      help="Older runs are removed when BlockFlow starts. Favorites are always kept."
      helpId={helpId}
      control={control()}
    >
      {load.kind === 'error' && (
        <SettingsLoadError title="Could not load the run history setting" message={load.message} onRetry={retry} />
      )}
      {save.state.kind === 'error' && <FieldError>{save.state.message}</FieldError>}
    </SettingsRow>
  )
}
