'use client'

import { useId, useState } from 'react'
import { toast } from 'sonner'

import { AlertPanel } from '@/components/alert-panel'
import { Button } from '@/components/ui/button'
import { FieldError } from '@/components/ui/field'
import { Skeleton } from '@/components/ui/skeleton'
import { useMutation } from '@/lib/mutation'
import type { ResourceHandle } from '@/lib/resource'
import { saveOutputFolder, type OutputFolderStatus } from '@/lib/settings/output-folder'

import { EARLIER_FILES_NOTE, OutputFolderField } from './output-folder-field'
import { SettingsHelp, SettingsLoadError, SettingsRow } from './settings-ui'

function savedFolder(status: OutputFolderStatus): string {
  return status.configured ?? status.in_use
}

/** The folder new files go to. A change applies immediately; nothing is moved
 * or deleted, and the previous folder joins the earlier ones. */
export function OutputFolderRow({ folder }: { folder: ResourceHandle<OutputFolderStatus> }) {
  const { resource: load, retry, refresh, setData } = folder
  const inputId = useId()
  const helpId = useId()
  // What the user typed; null follows the saved folder.
  const [draft, setDraft] = useState<string | null>(null)
  const saved = load.kind === 'ready' ? savedFolder(load.data) : ''
  const value = draft ?? saved

  const save = useMutation((next: string) => saveOutputFolder(next))
  const persist = async (next: string) => {
    const submitted = draft
    if ((await save.run(next)).status !== 'done') return
    toast.success(next
      ? `New files are saved to ${next}. Earlier files stay where they are and remain available.`
      : 'New files are saved to the default folder. Earlier files stay where they are and remain available.')
    // Re-read quietly: a failed read keeps the section (the change already
    // applies), and the field follows the saved folder only if the user has
    // not typed since.
    try {
      await refresh()
    } catch {
      setData((prev) => ({ ...prev, configured: next || null, in_use: next || prev.default, configured_unavailable: false }))
    }
    setDraft((current) => (current === submitted ? null : current))
  }

  const canSave = load.kind === 'ready' && !save.pending && value.trim() !== '' && value.trim() !== saved

  return (
    <SettingsRow
      title="Output folder"
      htmlFor={load.kind === 'ready' ? inputId : undefined}
      help={`New files are saved here, on the computer running BlockFlow. ${EARLIER_FILES_NOTE}`}
      helpId={helpId}
    >
      {load.kind === 'loading' && (
        <>
          <span className="sr-only">Loading the output folder…</span>
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-16" />
        </>
      )}

      {load.kind === 'error' && (
        <SettingsLoadError title="Could not load the output folder" message={load.message} onRetry={retry} />
      )}

      {load.kind === 'ready' && (
        <>
          <FolderInUse status={load.data} />
          <form
            className="flex flex-col gap-4"
            noValidate
            onSubmit={(e) => {
              e.preventDefault()
              if (canSave) void persist(value.trim())
            }}
          >
            <OutputFolderField
              id={inputId}
              describedBy={helpId}
              value={value}
              onChange={(v) => {
                setDraft(v)
                save.reset()
              }}
              picker={load.data.picker}
              disabled={save.pending}
              invalid={save.state.kind === 'error'}
            />
            {save.state.kind === 'error' && <FieldError>{save.state.message}</FieldError>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="outline" disabled={!canSave}>
                {save.pending ? 'Saving…' : 'Save'}
                {' '}<span className="sr-only">output folder</span>
              </Button>
              {load.data.configured && (
                <Button type="button" variant="ghost" disabled={save.pending} onClick={() => void persist('')}>
                  Use default
                  {' '}<span className="sr-only">output folder</span>
                </Button>
              )}
            </div>
          </form>
        </>
      )}
    </SettingsRow>
  )
}

/** The folder in use, only when it isn't the saved one the field already shows. */
function FolderInUse({ status }: { status: OutputFolderStatus }) {
  if (status.in_use === savedFolder(status)) return null
  const inUse = <span className="break-all font-mono text-foreground">{status.in_use}</span>
  if (!status.configured_unavailable) return <SettingsHelp>In use now: {inUse}</SettingsHelp>
  return (
    <AlertPanel variant="warning" className="text-sm">
      <p>
        The saved folder <span className="break-all font-mono">{status.configured}</span> isn&apos;t available (for
        example, an unplugged drive). New files go to {inUse} until it is back.
      </p>
    </AlertPanel>
  )
}
