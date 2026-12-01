'use client'

import { useId } from 'react'
import { BlockField } from '@/components/pipeline/block-field'
import { Input } from '@/components/ui/input'
import { ListSelect, ListSelectContent, ListSelectItem, ListSelectTrigger, ListSelectValue } from '@/components/ui/list-select'
import { Switch } from '@/components/ui/switch'
import {
  controlDraft,
  randomSeed,
  readControl,
  toDraft,
  type ControlDraft,
  type ControlDrafts,
} from '@/lib/remote-comfyui/controls'
import type { IntegerControl, RemoteControl, SeedControl, SelectControl } from '@/lib/remote-comfyui/types'
import { FieldError } from './field-error'

interface WorkflowControlsProps {
  controls: RemoteControl[]
  drafts: ControlDrafts
  onChange: (name: string, draft: ControlDraft) => void
  /** What the backend said about a control's current value. */
  serverError: (name: string) => string | null
}

/** One field per control in the workflow's manifest. */
export function WorkflowControls({ controls, drafts, onChange, serverError }: WorkflowControlsProps) {
  if (controls.length === 0) return null
  return (
    <div className="grid grid-cols-2 gap-2">
      {controls.map((control) => (
        <ControlField
          key={control.name}
          control={control}
          draft={controlDraft(drafts, control.name)}
          onChange={(draft) => onChange(control.name, draft)}
          serverError={serverError(control.name)}
        />
      ))}
    </div>
  )
}

interface FieldProps<C extends RemoteControl> {
  control: C
  draft: ControlDraft | undefined
  onChange: (draft: ControlDraft) => void
  serverError: string | null
}

function ControlField({ control, ...field }: FieldProps<RemoteControl>) {
  switch (control.type) {
    case 'select': return <SelectField control={control} {...field} />
    case 'integer': return <IntegerField control={control} {...field} />
    case 'seed': return <SeedField control={control} {...field} />
    default: {
      const unknown: never = control
      return unknown
    }
  }
}

function errorOf({ control, draft, serverError }: FieldProps<RemoteControl>): string | null {
  const read = readControl(control, draft)
  return read.ok ? serverError : read.message
}

function SelectField(props: FieldProps<SelectControl>) {
  const { control, draft, onChange } = props
  const id = useId()
  const error = errorOf(props)
  const value = String(draft === undefined ? control.default : draft)
  const listed = control.options.includes(value)
  return (
    <BlockField label={control.label}>
      <ListSelect value={value} onValueChange={onChange} isValueUnavailable={(v) => !control.options.includes(v)}>
        <ListSelectTrigger
          aria-label={control.label}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
        >
          <ListSelectValue>{() => value}</ListSelectValue>
        </ListSelectTrigger>
        <ListSelectContent>
          {!listed && (
            <ListSelectItem value={value} label={value} unavailableReason="This workflow does not offer it.">{value}</ListSelectItem>
          )}
          {control.options.map((option) => (
            <ListSelectItem key={option} value={option} label={option}>{option}</ListSelectItem>
          ))}
        </ListSelectContent>
      </ListSelect>
      <FieldError id={`${id}-error`} message={error} />
    </BlockField>
  )
}

function WholeNumberInput({ id, control, value, error, onChange }: {
  id: string
  control: IntegerControl | SeedControl
  value: string
  error: string | null
  onChange: (draft: ControlDraft) => void
}) {
  return (
    <>
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        min={control.min}
        max={control.max}
        step={1}
        value={value}
        onChange={(e) => onChange(toDraft(e.target.value))}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        className="h-7 text-xs"
      />
      <FieldError id={`${id}-error`} message={error} />
    </>
  )
}

function IntegerField(props: FieldProps<IntegerControl>) {
  const { control, draft, onChange } = props
  const id = useId()
  return (
    <BlockField label={control.unit ? `${control.label} (${control.unit})` : control.label} htmlFor={id}>
      <WholeNumberInput
        id={id}
        control={control}
        value={String(draft === undefined ? control.default : draft ?? '')}
        error={errorOf(props)}
        onChange={onChange}
      />
    </BlockField>
  )
}

function SeedField(props: FieldProps<SeedControl>) {
  const { control, draft, onChange } = props
  const id = useId()
  const random = draft === undefined || draft === null
  const error = errorOf(props)
  return (
    <div className="col-span-2 space-y-2">
      <label className="text-2xs flex items-center justify-between gap-2">
        Random seed each run
        <Switch
          size="sm"
          aria-label="Random seed each run"
          checked={random}
          onCheckedChange={(on) => onChange(on ? null : randomSeed(control))}
        />
      </label>
      {random ? (
        <FieldError id={`${id}-error`} message={error} />
      ) : (
        <BlockField label={control.label} htmlFor={id}>
          <WholeNumberInput id={id} control={control} value={String(draft)} error={error} onChange={onChange} />
        </BlockField>
      )}
    </div>
  )
}
