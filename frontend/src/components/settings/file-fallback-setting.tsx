'use client'

import { useId, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { useMutation } from '@/lib/mutation'
import { useResource } from '@/lib/resource'
import {
  getAssetStorageMode,
  setAssetStorageMode,
  type AssetStorageMode,
} from '@/lib/settings/client'

import { SettingsGroup, SettingsHelp, SettingsLoadError, SettingsPanel, SettingsRow } from './settings-ui'

const TITLE = 'If a provider refuses a local file'

const OPTIONS: Record<AssetStorageMode, { label: string; help: string }> = {
  local_only: {
    label: "Don't use a public link",
    help: "BlockFlow won't use tmpfiles.org. The run may fail.",
  },
  tmpfiles: {
    label: 'Use a temporary public link',
    help: 'Sends the file to tmpfiles.org. Anyone with the link can open it while it exists.',
  },
}
const MODES = Object.keys(OPTIONS) as AssetStorageMode[]

/** What happens to a local file the provider's own upload refuses. One choice
 * makes the file public, so it applies only after Save. */
export function FileFallbackSetting() {
  const id = useId()
  // The saved mode is what is persisted; the staged choice (null = none yet)
  // is persisted on Save.
  const { resource: load, retry, setData } = useResource(() => getAssetStorageMode(), [])
  const [staged, setStaged] = useState<AssetStorageMode | null>(null)
  const save = useMutation(async (next: AssetStorageMode) => {
    await setAssetStorageMode(next)
    setData(() => next)
  })

  const savedMode = load.kind === 'ready' ? load.data : null
  const mode = staged ?? savedMode
  const dirty = savedMode !== null && mode !== savedMode
  const disabled = savedMode === null || save.pending

  return (
    <SettingsGroup
      title={TITLE}
      help="Files you add to loaders stay on the computer running BlockFlow. They're sent to a provider only when a generation needs them."
    >
      {load.kind === 'error' && (
        <SettingsLoadError title="Could not load this setting" message={load.message} onRetry={retry} />
      )}
      <SettingsPanel loading={load.kind === 'loading' && 'Loading this setting…'}>
        <SettingsRow>
          <RadioGroup
            aria-label={TITLE}
            className="gap-4"
            value={mode ?? ''}
            disabled={disabled}
            onValueChange={(value) => {
              const next = MODES.find((option) => option === value)
              if (next) setStaged(next)
            }}
          >
            {MODES.map((value) => (
              <Field key={value} role={undefined} orientation="horizontal" data-disabled={disabled}>
                <RadioGroupItem id={`${id}-${value}`} value={value} aria-describedby={`${id}-${value}-help`} />
                <FieldContent>
                  <FieldLabel htmlFor={`${id}-${value}`}>{OPTIONS[value].label}</FieldLabel>
                  <FieldDescription id={`${id}-${value}-help`}>{OPTIONS[value].help}</FieldDescription>
                </FieldContent>
              </Field>
            ))}
          </RadioGroup>
        </SettingsRow>
        <SettingsRow>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                if (mode) void save.run(mode)
              }}
              disabled={disabled || !dirty}
            >
              {save.pending ? 'Saving…' : 'Save'}
              {' '}<span className="sr-only">choice for refused files</span>
            </Button>
            {dirty && !save.pending && <SettingsHelp>Unsaved changes.</SettingsHelp>}
          </div>
          {save.state.kind === 'error' && <FieldError>{save.state.message}</FieldError>}
        </SettingsRow>
      </SettingsPanel>
    </SettingsGroup>
  )
}
