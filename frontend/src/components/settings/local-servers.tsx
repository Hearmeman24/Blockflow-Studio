'use client'

import { Skeleton } from '@/components/ui/skeleton'
import { useResource } from '@/lib/resource'
import { LOCAL_LLM_SERVERS, getAppPref } from '@/lib/settings/client'

import { ServerAddressRow } from './server-address-row'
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
            <ServerAddressRow
              key={server.id}
              label={server.label}
              pref={server.pref}
              saved={load.data[server.pref] ?? ''}
              placeholder={server.defaultUrl}
              help={load.data[server.pref]
                ? `Using ${load.data[server.pref]}.`
                : `Using the default, ${server.defaultUrl}.`}
              clearLabel="Use default"
              clearedMessage={`${server.label} address reset to the default.`}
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
