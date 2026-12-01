'use client'

import { checkOpenRouterKey, refreshWriterProviders } from '@/lib/prompt-writer/api'

import { CustomServer } from './custom-server'
import { LocalServers } from './local-servers'
import { ProviderKeyRow } from './provider-key-row'
import { SettingsLoadError, SettingsPanel, SettingsSection } from './settings-ui'
import { useCredentials } from './use-credentials'

/** Settings → Prompt Writer: the OpenRouter key, the local LLM servers and the custom server. */
export function PromptWriterSection() {
  const { resource: load, retry, update } = useCredentials()
  return (
    <SettingsSection
      title="Prompt Writer"
      help="Connect an LLM to turn short ideas into full prompts. You don't need one to generate."
    >
      {load.kind === 'error' ? (
        <SettingsLoadError title="Could not load the API keys" message={load.message} onRetry={retry} />
      ) : (
        <SettingsPanel loading={load.kind === 'loading' && 'Loading the OpenRouter key…'}>
          <ProviderKeyRow
            status={load.kind === 'ready' ? load.data.openrouter_api_key : null}
            label="OpenRouter"
            checkKey={checkOpenRouterKey}
            onKeyChange={refreshWriterProviders}
            onStatusChange={update}
          />
        </SettingsPanel>
      )}
      <LocalServers />
      <CustomServer
        keyStatus={load.kind === 'ready' ? load.data.custom_llm_api_key : null}
        keysFailed={load.kind === 'error'}
        onKeyStatusChange={update}
      />
    </SettingsSection>
  )
}
