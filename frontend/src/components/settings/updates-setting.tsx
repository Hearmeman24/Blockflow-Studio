'use client'

/**
 * Settings → Updates & about: the version with Check now and its last result,
 * the same Update action as the nav indicator, automatic checks and the
 * channel. Prefs: `update_checks`, `update_channel`
 * (backend/app_update/settings.py).
 *
 * The version comes from the update status only. `/api/app/version` adds the
 * commit and branch, so when it fails only those are missing.
 */
import { useId } from 'react'
import useSWR from 'swr'
import { Button } from '@/components/ui/button'
import { FieldError } from '@/components/ui/field'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { useAppUpdate } from '@/components/app-update/app-update-provider'
import { ManualUpdate, ReleaseNotes } from '@/components/app-update/update-indicator'
import { fetchVersion, VERSION_URL, type UpdateStatus, type VersionInfo } from '@/lib/app-update/client'
import { formatRelativeTime } from '@/lib/format-time'
import { useMutation } from '@/lib/mutation'
import { fromSWR, type Resource } from '@/lib/resource'
import { setAppPref } from '@/lib/settings/client'
import { cn } from '@/lib/utils'

import {
  ROW_SELECT_WIDTH, SettingsHelp, SettingsLoadError, SettingsPanel, SettingsRow, SettingsSwitchRow,
} from './settings-ui'

const APP_NAME = 'BlockFlow Studio'
const CHECKS_ROW = {
  title: 'Check for updates automatically',
  help: 'Checks GitHub at most every 6 hours and sends nothing about you.',
}
const CHANNEL_ROW = {
  title: 'Update channel',
  help: 'Beta includes pre-releases. Stable has full releases only.',
}

export function UpdatesSetting() {
  const { status, error, isLoading, refresh } = useAppUpdate()
  // A retry after an error shows the loading rows again.
  const load: Resource<UpdateStatus> = !status && isLoading
    ? { kind: 'loading' }
    : fromSWR({ data: status, error })
  switch (load.kind) {
    case 'loading':
      return (
        <SettingsPanel data-testid="updates-loading" loading="Loading the update status…">
          <SettingsRow
            title={APP_NAME}
            details={<Skeleton className="h-5 w-64 max-w-full" />}
            control={<Skeleton className="h-8 w-24" />}
          />
          <SettingsRow {...CHECKS_ROW} inline control={<Skeleton className="h-5 w-8" />} />
          <SettingsRow {...CHANNEL_ROW} control={<Skeleton className={cn('h-9', ROW_SELECT_WIDTH)} />} />
        </SettingsPanel>
      )
    case 'error':
      return (
        <SettingsLoadError
          title="Could not read the update status"
          message="BlockFlow did not answer. It may still be starting."
          onRetry={() => void refresh()}
        />
      )
    case 'ready':
      return <UpdateRows status={load.data} />
  }
}

function UpdateRows({ status }: { status: UpdateStatus }) {
  const channelId = useId()
  const channelHelpId = useId()
  const { checkNow, refresh } = useAppUpdate()
  const version = fromSWR(useSWR(VERSION_URL, fetchVersion, { shouldRetryOnError: false, revalidateOnFocus: false }))
  const build = buildText(version)
  // One pending and error state per action, so a slow check does not lock the
  // channel and a failed save is not reported as a failed check.
  const savePref = async (name: string, value: string) => {
    await setAppPref(name, value)
    await refresh()
  }
  const saveFailed = { message: () => 'Could not save this setting. Try again.' }
  const channel = useMutation((value: string) => savePref('update_channel', value), saveFailed)
  const checks = useMutation((enabled: boolean) => savePref('update_checks', enabled ? 'true' : 'false'), saveFailed)
  const check = useMutation(() => checkNow(), { message: () => 'Could not check for updates. Try again.' })

  return (
    <SettingsPanel>
      <SettingsRow
        title={<>{APP_NAME} <span>{status.current}</span></>}
        details={(
          <>
            <SettingsHelp aria-live="polite">
              {status.checked_at ? `Last checked ${formatRelativeTime(new Date(status.checked_at * 1000).toISOString())}. ` : ''}
              {status.status === 'ok' && !status.update_available ? 'BlockFlow is up to date.' : status.message}
            </SettingsHelp>
            {build && <SettingsHelp className="break-all">{build}</SettingsHelp>}
            {!status.update_available && !status.supported && status.reason && (
              <SettingsHelp>This copy cannot update itself: {status.reason}</SettingsHelp>
            )}
          </>
        )}
        control={(
          <Button type="button" size="sm" variant="outline" disabled={check.pending || !status.checks_enabled}
            onClick={() => void check.run()}>
            Check now
          </Button>
        )}
      >
        {check.state.kind === 'error' && <FieldError>{check.state.message}</FieldError>}
      </SettingsRow>

      <AvailableUpdate status={status} />

      <SettingsSwitchRow {...CHECKS_ROW} checked={status.checks_enabled} disabled={checks.pending}
        onCheckedChange={(checked) => void checks.run(checked)}>
        {checks.state.kind === 'error' && <FieldError>{checks.state.message}</FieldError>}
      </SettingsSwitchRow>

      <SettingsRow
        {...CHANNEL_ROW}
        htmlFor={channelId}
        helpId={channelHelpId}
        control={(
          <Select value={status.channel} disabled={channel.pending} onValueChange={(v) => void channel.run(v)}>
            <SelectTrigger id={channelId} aria-describedby={channelHelpId} className={ROW_SELECT_WIDTH}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="beta">Beta</SelectItem>
              <SelectItem value="stable">Stable</SelectItem>
            </SelectContent>
          </Select>
        )}
      >
        {channel.state.kind === 'error' && <FieldError>{channel.state.message}</FieldError>}
      </SettingsRow>
    </SettingsPanel>
  )
}

/** The commit and branch, as far as they are known. */
function buildText(version: Resource<VersionInfo>): string | null {
  switch (version.kind) {
    case 'loading':
    case 'error':
      return null
    case 'ready': {
      const { commit, branch } = version.data
      if (commit) return branch ? `Commit ${commit} on ${branch}` : `Commit ${commit}`
      return branch ? `Branch ${branch}` : null
    }
  }
}

function AvailableUpdate({ status }: { status: UpdateStatus }) {
  const { requestUpdate, dismiss, updating } = useAppUpdate()
  const { latest } = status
  if (!status.update_available || !latest) return null
  return (
    <SettingsRow
      title={(
        <>
          {latest.tag} is available{latest.prerelease ? ' (beta)' : ''}
          {status.dismissed === 'skipped' && <span className="font-normal text-muted-foreground">(skipped)</span>}
        </>
      )}
      details={(
        <a href={latest.url} target="_blank" rel="noopener noreferrer"
          className="w-fit py-0.5 text-link underline-offset-4 hover:text-link-hover hover:underline">
          View the release on GitHub
          {' '}<span className="sr-only">(opens in a new tab)</span>
        </a>
      )}
      control={status.supported && (
        <>
          {status.dismissed && (
            <Button type="button" size="sm" variant="ghost" onClick={() => void dismiss('clear')}>
              Show the update notice again
            </Button>
          )}
          <Button type="button" size="sm" disabled={updating} onClick={requestUpdate}>Update now</Button>
        </>
      )}
    >
      <ReleaseNotes release={latest} />
      {!status.supported && <ManualUpdate status={status} />}
    </SettingsRow>
  )
}
