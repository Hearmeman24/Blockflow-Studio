'use client'

import { useResource } from '@/lib/resource'
import { listCredentials, type CredentialName, type CredentialStatus } from '@/lib/settings/client'

function unconfigured(name: CredentialName): CredentialStatus {
  return { name, configured: false, last4: null, updated_at: null }
}

function toRecord(list: CredentialStatus[]): Record<CredentialName, CredentialStatus> {
  const record = {
    kie_api_key: unconfigured('kie_api_key'),
    piapi_api_key: unconfigured('piapi_api_key'),
    openrouter_api_key: unconfigured('openrouter_api_key'),
    custom_llm_api_key: unconfigured('custom_llm_api_key'),
  }
  for (const status of list) {
    if (status.name in record) record[status.name] = status
  }
  return record
}

/** Every key's status, and `update` for a row that saved or removed its key. */
export function useCredentials() {
  const { resource, retry, setData } = useResource(async () => toRecord(await listCredentials()), [])
  const update = (next: CredentialStatus) => {
    setData((statuses) => ({ ...statuses, [next.name]: next }))
  }
  return { resource, retry, update }
}
