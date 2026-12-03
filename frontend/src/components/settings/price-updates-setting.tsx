'use client'

/**
 * Settings → Costs: "Keep cost estimates current". Turns the price-list
 * download (`price_ledger_updates` app pref) on or off and says which price
 * list the estimates use. On by default (the public ledger repository);
 * inactive only when `PRICE_LEDGER_URL` is overridden to empty.
 */
import { FieldError } from '@/components/ui/field'
import { Skeleton } from '@/components/ui/skeleton'
import { useMutation } from '@/lib/mutation'
import { useResource } from '@/lib/resource'
import { setAppPref } from '@/lib/settings/client'

import { SettingsGroup, SettingsHelp, SettingsLoadError, SettingsPanel, SettingsRow, SettingsSwitchRow } from './settings-ui'

export const PRICE_LEDGER_UPDATES_PREF = 'price_ledger_updates'
export const PRICING_STATUS_URL = '/api/pricing/status'

interface PricingStatus {
  active: 'ledger' | 'bundled'
  ledger: { generated_at: string; entries: number }
  remote: { configured: boolean; enabled: boolean }
  last_refresh?: { status: string } | null
}

async function fetchStatus(): Promise<PricingStatus> {
  const res = await fetch(PRICING_STATUS_URL)
  const body = (await res.json().catch(() => null)) as Partial<PricingStatus> | null
  if (!res.ok || !body?.remote || !body.ledger) throw new Error(`HTTP ${res.status}`)
  return body as PricingStatus
}

const ROW = {
  title: 'Keep cost estimates current',
  help: 'BlockFlow downloads public prices from Hearmeman24/blockflow-prices on GitHub at most twice a day. '
    + 'It sends nothing about you, your keys or your runs.',
}

/** Which prices the estimates use, and why when it isn't the downloaded list. */
function pricesInUse(status: PricingStatus): string[] {
  const date = status.ledger.generated_at.slice(0, 10)
  const lines = [status.active === 'ledger'
    ? `Using the downloaded price list from ${date}.`
    : `Using the prices bundled with this version (${date}).`]
  if (!status.remote.configured) {
    lines.push('Inactive: no price list address is configured, so the prices bundled with this version are used.')
  } else if (status.remote.enabled && status.last_refresh?.status === 'not_available') {
    lines.push('The online price list is not available yet, so the prices bundled with this version are used.')
  }
  return lines
}

export function PriceUpdatesSetting() {
  const load = useResource(() => fetchStatus(), [])
  const toggle = useMutation(async (next: boolean) => {
    await setAppPref(PRICE_LEDGER_UPDATES_PREF, next ? 'true' : 'false')
    const fresh = await fetchStatus()
    load.setData(() => fresh)
  })

  const row = () => {
    switch (load.resource.kind) {
      case 'loading':
        return (
          <SettingsRow
            {...ROW}
            inline
            details={<Skeleton className="h-5 w-64 max-w-full" />}
            control={<Skeleton className="h-5 w-8" />}
          />
        )
      case 'error':
        return (
          <SettingsRow {...ROW}>
            <SettingsLoadError
              title="Could not read the price list status"
              message={load.resource.message}
              onRetry={load.retry}
            />
          </SettingsRow>
        )
      case 'ready': {
        const status = load.resource.data
        return (
          <SettingsSwitchRow
            {...ROW}
            details={pricesInUse(status).map((line) => <SettingsHelp key={line}>{line}</SettingsHelp>)}
            checked={status.remote.enabled}
            disabled={!status.remote.configured || toggle.pending}
            onCheckedChange={(checked) => void toggle.run(checked)}
          >
            {toggle.state.kind === 'error' && <FieldError>Could not save this setting. Try again.</FieldError>}
          </SettingsSwitchRow>
        )
      }
    }
  }

  return (
    <SettingsGroup title="Price list">
      <SettingsPanel loading={load.resource.kind === 'loading' && 'Loading the price list status…'}>
        {row()}
      </SettingsPanel>
    </SettingsGroup>
  )
}
