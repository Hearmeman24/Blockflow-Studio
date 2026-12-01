'use client'

import { useId, useState } from 'react'

import { Button } from '@/components/ui/button'
import { FieldDescription } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { chooseFolder, type OutputFolderStatus } from '@/lib/settings/output-folder'
import { useOpenedLocally } from '@/lib/settings/use-opened-locally'

export const EARLIER_FILES_NOTE =
  'If you change it, earlier files stay where they are and remain available.'

interface Props {
  /** Id of the path input, for its label. */
  id: string
  /** Id of the help text the caller shows for the input. */
  describedBy?: string
  value: string
  onChange: (value: string) => void
  /** From GET /api/settings/output-folder; null while unknown. */
  picker: OutputFolderStatus['picker'] | null
  disabled?: boolean
  invalid?: boolean
}

/**
 * Output folder path input, shared by Settings and first-run setup; the caller
 * adds the label and help. Typing a path always works. "Choose folder" opens
 * the operating system's folder dialog on the computer running BlockFlow, so
 * it is offered only when this page is open there.
 */
export function OutputFolderField({ id, describedBy, value, onChange, picker, disabled, invalid }: Props) {
  const messageId = useId()
  const openedLocally = useOpenedLocally()
  const [picking, setPicking] = useState(false)
  // The last dialog attempt's message ("busy", or "unavailable" when the
  // backend could not open one). It never disables the button: the next
  // attempt may work. Only the picker status from the backend disables it.
  const [message, setMessage] = useState<string | null>(null)

  const reason = picker && !picker.available ? picker.reason : null
  const canPick = !disabled && !picking && reason === null
  const pickerText = openedLocally ? reason ?? message : null

  const handleChoose = async () => {
    if (picking) return
    setPicking(true)
    setMessage(null)
    const trimmed = value.trim()
    const result = await chooseFolder(trimmed || undefined)
    setPicking(false)
    if (result.status === 'chosen') onChange(result.path)
    else if (result.status === 'unavailable' || result.status === 'busy') setMessage(result.message)
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          id={id}
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={[describedBy, messageId].filter(Boolean).join(' ')}
          aria-invalid={invalid ? true : undefined}
          className="font-mono"
        />
        {openedLocally && (
          <Button type="button" variant="outline" onClick={() => void handleChoose()} disabled={!canPick}>
            {picking ? 'Waiting for dialog…' : 'Choose folder…'}
          </Button>
        )}
      </div>
      {/* Always there, so a message is announced; out of the layout until there is one. */}
      <FieldDescription id={messageId} aria-live="polite" className={pickerText ? undefined : 'sr-only'}>
        {pickerText}
      </FieldDescription>
    </div>
  )
}
