'use client'

import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { checkCustomServer, refreshWriterProviders, type CustomServerCheck } from '@/lib/prompt-writer/api'
import { createRequestGate, useResource } from '@/lib/resource'
import { CUSTOM_LLM_PREF, getAppPref, getCredential, type CredentialStatus } from '@/lib/settings/client'

import { ProviderKeyRow, Verdict } from './provider-key-row'
import { ServerAddressRow } from './server-address-row'
import { SettingsGroup, SettingsHelp, SettingsLoadError, SettingsPanel, SettingsRow } from './settings-ui'

const LABEL = 'Custom server'

interface Props {
  /** The key's status; null until it loads. */
  keyStatus: CredentialStatus | null
  /** The keys could not be loaded (the section shows that error). */
  keysFailed: boolean
  onKeyStatusChange: (status: CredentialStatus) => void
}

type Check =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'result'; result: CustomServerCheck }
  | { kind: 'error' }

/**
 * Any OpenAI-compatible server: its address, a check and an optional key. The
 * backend deletes the key when the address changes, so it never reaches
 * another server; the key row shows once there is an address.
 */
export function CustomServer({ keyStatus, keysFailed, onKeyStatusChange }: Props) {
  const { resource: load, retry, setData } = useResource(async () => (await getAppPref(CUSTOM_LLM_PREF)) ?? '', [])
  const [check, setCheck] = useState<Check>({ kind: 'idle' })
  // A check answers for the address and key saved when it started: a late
  // answer is dropped after either changes.
  const [gate] = useState(createRequestGate)
  useEffect(() => () => gate.invalidate(), [gate])

  const forgetCheck = () => {
    gate.invalidate()
    setCheck({ kind: 'idle' })
  }

  const onSaved = async (address: string) => {
    forgetCheck()
    setData(() => address)
    const status = await getCredential('custom_llm_api_key')
    if (status) onKeyStatusChange(status)
  }

  const runCheck = async () => {
    const token = gate.begin()
    setCheck({ kind: 'checking' })
    try {
      const result = await checkCustomServer()
      if (gate.isCurrent(token)) setCheck({ kind: 'result', result })
    } catch {
      if (gate.isCurrent(token)) setCheck({ kind: 'error' })
    }
  }

  const saved = load.kind === 'ready' ? load.data : ''
  return (
    <SettingsGroup
      title={LABEL}
      help="Connect any OpenAI-compatible server, such as LiteLLM, oMLX, vLLM or llama.cpp. In its address, localhost means the computer running BlockFlow."
    >
      {load.kind === 'error' ? (
        <SettingsLoadError title="Could not load the custom server settings" message={load.message} onRetry={retry} />
      ) : (
        <SettingsPanel loading={load.kind === 'loading' && 'Loading custom server settings…'}>
          {load.kind === 'ready' ? (
            <ServerAddressRow
              label={LABEL}
              namedByGroup
              pref={CUSTOM_LLM_PREF}
              saved={saved}
              placeholder="http://localhost:4000"
              help={saved
                ? 'Changing or removing the address deletes its saved key.'
                : 'Without a path, /v1 is added.'}
              clearLabel="Remove"
              clearedMessage={`${LABEL} removed.`}
              onSaved={onSaved}
              action={(dirty) => saved && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={dirty || check.kind === 'checking'}
                  onClick={() => void runCheck()}
                >
                  {check.kind === 'checking' ? 'Checking…' : 'Check'}
                  {' '}<span className="sr-only">{LABEL}</span>
                </Button>
              )}
            >
              {/* Always there, so a result is announced; out of the layout until there is one. */}
              <div role="status" aria-live="polite" className={check.kind === 'idle' ? 'sr-only' : undefined}>
                <CheckOutcome check={check} />
              </div>
            </ServerAddressRow>
          ) : (
            <SettingsRow title="Address" details={<Skeleton className="h-5 w-64 max-w-full" />}>
              <Skeleton className="h-9 w-full" />
            </SettingsRow>
          )}
          {saved && !keysFailed && (
            <ProviderKeyRow
              status={keyStatus}
              label={LABEL}
              title="API key"
              keyHelp="Only needed if your server asks for one. The key is saved on the computer running BlockFlow, sent only to this server, and isn't shown again after you save it."
              onKeyChange={() => { forgetCheck(); refreshWriterProviders() }}
              onStatusChange={onKeyStatusChange}
            />
          )}
        </SettingsPanel>
      )}
    </SettingsGroup>
  )
}

function CheckOutcome({ check }: { check: Check }) {
  switch (check.kind) {
    case 'idle':
      return null
    case 'checking':
      return <SettingsHelp>Checking the server…</SettingsHelp>
    case 'error':
      return (
        <Verdict variant="warning" name="Not checked">
          Could not check the server. Make sure BlockFlow is running, then try again.
        </Verdict>
      )
    case 'result': {
      const { ok, models, message } = check.result
      if (!ok) return <Verdict variant="error" name="Not connected">{message}</Verdict>
      return models === null
        ? <Verdict variant="warning" name="No model list">{message}</Verdict>
        : <Verdict variant="success" name="Connected">{message}</Verdict>
    }
  }
}
