'use client'

import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { useMutation } from '@/lib/mutation'
import { refreshWriterProviders } from '@/lib/prompt-writer/api'
import { getAppPref, setAppPref } from '@/lib/settings/client'

import { SettingsRow } from './settings-ui'

interface Props {
  /** The server's name, used in labels and messages: "Ollama" -> "Ollama address". */
  label: string
  /** The group is already named after the server, so the row shows "Address". */
  namedByGroup?: boolean
  pref: string
  saved: string
  placeholder: string
  help: ReactNode
  /** The button that clears the saved address. */
  clearLabel: string
  clearedMessage: string
  /** Called with the address the backend kept. */
  onSaved: (value: string) => void | Promise<void>
  /** Beside Save, such as a check; `dirty` while the field differs from the saved address. */
  action?: (dirty: boolean) => ReactNode
  /** Under the field. */
  children?: ReactNode
}

/** A server's address: a field, Save and a button that clears it. */
export function ServerAddressRow({
  label, namedByGroup = false, pref, saved, placeholder, help, clearLabel, clearedMessage, onSaved, action, children,
}: Props) {
  const inputId = useId()
  const helpId = useId()
  // What the user typed; null follows the saved address.
  const [draft, setDraft] = useState<string | null>(null)
  const value = draft ?? saved
  const save = useMutation(async (next: string) => {
    await setAppPref(pref, next)
    // The backend stores the address normalised, so show what it kept.
    const kept = next.trim() ? (await getAppPref(pref)) ?? '' : ''
    await onSaved(kept)
  })

  const persist = async (next: string) => {
    const submitted = draft
    const result = await save.run(next)
    if (result.status !== 'done') return
    setDraft((current) => (current === submitted ? null : current))
    refreshWriterProviders()
    toast.success(next.trim() ? `${label} address saved.` : clearedMessage)
  }

  const dirty = value.trim() !== saved.trim()
  const canSave = !save.pending && dirty
  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (canSave) void persist(value)
  }

  const failed = save.state.kind === 'error'
  return (
    <SettingsRow
      title={namedByGroup
        ? <span><span className="sr-only">{label}{' '}</span><span className="capitalize">address</span></span>
        : <>{label}{' '}<span className="sr-only">address</span></>}
      htmlFor={inputId}
      help={help}
      helpId={helpId}
    >
      <form className="flex flex-col gap-2 sm:flex-row" onSubmit={onSubmit} noValidate>
        <Input
          id={inputId}
          value={value}
          onChange={(e) => { setDraft(e.target.value); save.reset() }}
          placeholder={placeholder}
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          aria-describedby={helpId}
          aria-invalid={failed ? true : undefined}
          className="font-mono"
        />
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button type="submit" variant="outline" disabled={!canSave}>
            {save.pending ? 'Saving…' : 'Save'}
            {' '}<span className="sr-only">{label} address</span>
          </Button>
          {action?.(dirty || save.pending)}
          {saved && (
            <Button type="button" variant="ghost" disabled={save.pending} onClick={() => void persist('')}>
              {clearLabel}
              {' '}<span className="sr-only">{label} address</span>
            </Button>
          )}
        </div>
      </form>
      {save.state.kind === 'error' && <FieldError>{save.state.message}</FieldError>}
      {children}
    </SettingsRow>
  )
}
