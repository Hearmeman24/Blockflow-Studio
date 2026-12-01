'use client'

import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { AlertPanel } from '@/components/alert-panel'
import { BlockField } from '@/components/pipeline/block-field'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { RemoteConnection } from '@/lib/remote-comfyui/types'
import type { RemoteConnectionHandle } from '@/lib/remote-comfyui/use-remote-connection'
import { FieldError } from './field-error'
import { TemplateLink } from './template-link'

interface ConnectionPanelProps {
  connection: RemoteConnection
  save: RemoteConnectionHandle['save']
  clear: RemoteConnectionHandle['clear']
}

/** Connect, change or remove the pod. The change applies to every Remote ComfyUI block. */
export function ConnectionPanel({ connection, save, clear }: ConnectionPanelProps) {
  const [changing, setChanging] = useState(false)
  const errorId = useId()

  const remove = (label: string) => (
    <Button type="button" variant="ghost" size="xs" disabled={clear.pending} onClick={() => void clear.run()}>
      {label}
    </Button>
  )
  const form = (extra: ReactNode) => <ConnectForm save={save} onSaved={() => setChanging(false)}>{extra}</ConnectForm>

  let body: ReactNode
  switch (connection.status) {
    case 'not_configured':
      body = form(null)
      break
    case 'invalid':
      body = (
        <div className="space-y-2">
          <AlertPanel variant="error">The saved address is not valid, so it is not used. Paste it again or remove it.</AlertPanel>
          {form(remove('Remove'))}
        </div>
      )
      break
    case 'configured':
      body = changing
        ? form(
            <Button type="button" variant="ghost" size="xs" onClick={() => { save.reset(); setChanging(false) }}>Cancel</Button>,
          )
        : (
            <div className="flex min-w-0 items-center gap-1">
              <span className="min-w-0 flex-1 truncate text-xs">{connection.label}</span>
              <Button type="button" variant="ghost" size="xs" onClick={() => setChanging(true)}>Change</Button>
              {remove('Disconnect')}
            </div>
          )
      break
    default: {
      const unknown: never = connection.status
      body = unknown
    }
  }

  return (
    <div className="space-y-1">
      {body}
      <FieldError id={errorId} message={clear.state.kind === 'error' ? clear.state.message : null} />
    </div>
  )
}

/** The typed address lives only in this form: never in the flow or browser storage. */
function ConnectForm({ save, onSaved, children }: {
  save: RemoteConnectionHandle['save']
  onSaved: () => void
  children: ReactNode
}) {
  const [url, setUrl] = useState('')
  const id = useId()
  const errorId = `${id}-error`
  const error = save.state.kind === 'error' ? save.state.message : null

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const result = await save.run(url)
    if (result.status !== 'done') return
    setUrl('')
    onSaved()
  }

  return (
    <form noValidate onSubmit={submit}>
      <BlockField label="Pod address" htmlFor={id}>
        <div className="flex min-w-0 items-center gap-1">
          <Input
            id={id}
            type="url"
            value={url}
            onChange={(e) => { save.reset(); setUrl(e.target.value) }}
            placeholder="https://<pod id>-8188.proxy.runpod.net"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            className="h-7 min-w-0 flex-1 text-xs"
          />
          <Button type="submit" variant="outline" size="xs" disabled={save.pending || !url.trim()}>
            {save.pending ? 'Connecting…' : 'Connect'}
          </Button>
          {children}
        </div>
        <FieldError id={errorId} message={error} />
        <p className="text-2xs text-muted-foreground">
          Use a pod from a compatible template, not just any ComfyUI pod.
        </p>
        <TemplateLink />
      </BlockField>
    </form>
  )
}
