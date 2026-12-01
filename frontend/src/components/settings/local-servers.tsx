'use client'

import { useId, useState, type FormEvent } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { useMutation } from '@/lib/mutation'
import { refreshWriterProviders } from '@/lib/prompt-writer/api'
import { useResource } from '@/lib/resource'
import { LOCAL_LLM_SERVERS, getAppPref, setAppPref, type LocalLlmServer } from '@/lib/settings/client'

import { SettingsGroup, SettingsLoadError, SettingsPanel, SettingsRow } from './settings-ui'

/**
 * Addresses of the local Ollama and LM Studio servers used by the Prompt
 * Writer block. The backend validates each one (http/https, no credentials,
 * query or fragment) and stores it normalised; an empty value means the default.
 */
export function LocalServers() {
  const { resource: load, retry, setData } = useResource(async () => {
    const values = await Promise.all(LOCAL_LLM_SERVERS.map((s) => getAppPref(s.pref)))
    return Object.fromEntries(LOCAL_LLM_SERVERS.map((s, i) => [s.pref, values[i] ?? ''])) as Record<string, string>
  }, [])

  return (
    <SettingsGroup
      title="Local servers"
      help="Run on the computer running BlockFlow or on your network. A server is available only while it's running with a model."
    >
      {load.kind === 'error' ? (
        <SettingsLoadError title="Could not load the local server settings" message={load.message} onRetry={retry} />
      ) : (
        <SettingsPanel loading={load.kind === 'loading' && 'Loading local server settings…'}>
          {LOCAL_LLM_SERVERS.map((server) => (load.kind === 'ready' ? (
            <ServerRow
              key={server.id}
              server={server}
              saved={load.data[server.pref] ?? ''}
              onSaved={(value) => setData((prev) => ({ ...prev, [server.pref]: value }))}
            />
          ) : (
            <SettingsRow key={server.id} title={server.label} details={<Skeleton className="h-5 w-64 max-w-full" />}>
              <Skeleton className="h-9 w-full" />
            </SettingsRow>
          )))}
        </SettingsPanel>
      )}
    </SettingsGroup>
  )
}

function ServerRow({ server, saved, onSaved }: {
  server: LocalLlmServer
  saved: string
  onSaved: (value: string) => void
}) {
  const inputId = useId()
  const helpId = useId()
  // What the user typed; null follows the saved address.
  const [draft, setDraft] = useState<string | null>(null)
  const value = draft ?? saved
  const save = useMutation(async (next: string) => {
    await setAppPref(server.pref, next)
    // The backend stores the address normalised, so show what it kept.
    return next.trim() ? (await getAppPref(server.pref)) ?? '' : ''
  })

  const persist = async (next: string) => {
    const submitted = draft
    const result = await save.run(next)
    if (result.status !== 'done') return
    onSaved(result.value)
    setDraft((current) => (current === submitted ? null : current))
    refreshWriterProviders()
    toast.success(next.trim()
      ? `${server.label} address saved.`
      : `${server.label} address reset to the default.`)
  }

  const canSave = !save.pending && value.trim() !== saved.trim()
  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (canSave) void persist(value)
  }

  const failed = save.state.kind === 'error'
  return (
    <SettingsRow
      title={<>{server.label}{' '}<span className="sr-only">address</span></>}
      htmlFor={inputId}
      help={saved ? `Using ${saved}.` : `Using the default, ${server.defaultUrl}.`}
      helpId={helpId}
    >
      <form className="flex flex-col gap-2 sm:flex-row" onSubmit={onSubmit} noValidate>
        <Input
          id={inputId}
          value={value}
          onChange={(e) => { setDraft(e.target.value); save.reset() }}
          placeholder={server.defaultUrl}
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
            {' '}<span className="sr-only">{server.label} address</span>
          </Button>
          {saved && (
            <Button type="button" variant="ghost" disabled={save.pending} onClick={() => void persist('')}>
              Use default
              {' '}<span className="sr-only">{server.label} address</span>
            </Button>
          )}
        </div>
      </form>
      {save.state.kind === 'error' && <FieldError>{save.state.message}</FieldError>}
    </SettingsRow>
  )
}
