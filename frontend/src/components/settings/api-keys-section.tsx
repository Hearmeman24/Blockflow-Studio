'use client'

import { ProviderKeyRow } from './provider-key-row'
import { PROVIDER_KEY_SPECS } from './provider-keys'
import { SettingsLoadError, SettingsPanel, SettingsSection } from './settings-ui'
import { useCredentials } from './use-credentials'

/** Settings → API keys: the Kie and PiAPI keys that run generations. */
export function ApiKeysSection() {
  const { resource: load, retry, update } = useCredentials()
  return (
    <SettingsSection
      title="API keys"
      help="You pay each provider directly. Keys stay on the computer running BlockFlow. Some models need a Kie key."
    >
      {load.kind === 'error' ? (
        <SettingsLoadError title="Could not load your API keys" message={load.message} onRetry={retry} />
      ) : (
        <SettingsPanel loading={load.kind === 'loading' && 'Loading API keys…'}>
          {PROVIDER_KEY_SPECS.map((spec) => (
            <ProviderKeyRow
              key={spec.credential}
              status={load.kind === 'ready' ? load.data[spec.credential] : null}
              label={spec.label}
              provider={spec.provider}
              onStatusChange={update}
            />
          ))}
        </SettingsPanel>
      )}
    </SettingsSection>
  )
}
