'use client'

import { useId } from 'react'
import { ChoiceChip, NumberChip, SecondsStepper } from '@/components/byok/generation-settings'
import { settingTip } from '@/components/chip-tooltip'
import { BlockField } from '@/components/pipeline/block-field'
import { Input } from '@/components/ui/input'
import { controlDraft, readControl, toDraft, type ControlDraft, type ControlDrafts } from '@/lib/remote-comfyui/controls'
import type { IntegerControl, RemoteControl, SeedControl, SelectControl } from '@/lib/remote-comfyui/types'
import { FieldError } from './field-error'

interface WorkflowControlsProps {
  controls: RemoteControl[]
  drafts: ControlDrafts
  onChange: (name: string, draft: ControlDraft) => void
  /** What the backend said about a control's current value. */
  serverError: (name: string) => string | null
}

interface FieldProps<C extends RemoteControl> {
  control: C
  draft: ControlDraft | undefined
  onChange: (draft: ControlDraft) => void
  error: string | null
  /** The id of the error. */
  errorId: string
}

/** A control's place among the chips, as in the generation blocks. Null: a field below them. */
function chipOrder(control: RemoteControl): number | null {
  switch (control.type) {
    case 'integer': return control.unit === 's' ? 0 : null
    case 'select': return control.name === 'resolution' ? 1 : control.name === 'aspect_ratio' ? 2 : 3
    case 'seed': return 4
    default: {
      const unknown: never = control
      return unknown
    }
  }
}

/** The settings in the workflow's manifest, as the generation blocks' chips. */
export function WorkflowControls({ controls, drafts, onChange, serverError }: WorkflowControlsProps) {
  const id = useId()
  const propsFor = <C extends RemoteControl>(control: C): FieldProps<C> => {
    const draft = controlDraft(drafts, control.name)
    const read = readControl(control, draft)
    return {
      control, draft, error: read.ok ? serverError(control.name) : read.message, errorId: `${id}-${control.name}-error`,
      onChange: (next) => onChange(control.name, next),
    }
  }
  const chips = controls
    .filter((control) => chipOrder(control) !== null)
    .sort((a, b) => chipOrder(a)! - chipOrder(b)!)
    .map(propsFor)
  const fields = controls.filter((control) => control.type === 'integer').filter((control) => chipOrder(control) === null)
  return (
    <>
      {chips.length > 0 && (
        <div className="space-y-1.5">
          <div role="toolbar" aria-label="Settings" className="flex min-w-0 flex-wrap gap-1">
            {chips.map((chip) => <ControlChip key={chip.control.name} {...chip} />)}
          </div>
          {chips.map((chip) => <FieldError key={chip.control.name} id={chip.errorId} message={chip.error} />)}
        </div>
      )}
      {fields.length > 0 && (
        <div className="grid grid-cols-2 gap-2">
          {fields.map((control) => <IntegerField key={control.name} {...propsFor(control)} />)}
        </div>
      )}
    </>
  )
}

function ControlChip({ control, ...chip }: FieldProps<RemoteControl>) {
  switch (control.type) {
    case 'select': return <SelectChip control={control} {...chip} />
    case 'integer': return <SecondsChip control={control} {...chip} />
    case 'seed': return <SeedChip control={control} {...chip} />
    default: {
      const unknown: never = control
      return unknown
    }
  }
}

/** The generation blocks' tooltips. */
const DESCRIPTION: ReadonlyMap<string, string> = new Map([
  ['resolution', 'Output resolution.'],
  ['aspect_ratio', 'Output aspect ratio.'],
])

/** "9:16" for "9:16 (Portrait Widescreen)". */
const shortRatio = (option: string) => /^\d+:\d+/.exec(option)?.[0] ?? option

function SelectChip({ control, draft, onChange, error, errorId }: FieldProps<SelectControl>) {
  return (
    <ChoiceChip
      keyName={control.name}
      label={control.label}
      description={DESCRIPTION.get(control.name) ?? ''}
      choice={{ values: control.options, default: control.default }}
      value={String(draft === undefined ? control.default : draft)}
      invalid={error !== null}
      onChange={onChange}
      format={control.name === 'aspect_ratio' ? shortRatio : undefined}
      describedBy={error ? errorId : undefined}
    />
  )
}

function SecondsChip({ control, draft, onChange, error, errorId }: FieldProps<IntegerControl>) {
  const { label, min, max } = control
  const value = draft === undefined ? control.default : draft
  // What is not a whole number is shown as it is, and a step starts from the default.
  const whole = typeof value === 'number' && Number.isSafeInteger(value)
  const text = String(value ?? '') || '?'
  return (
    <SecondsStepper
      label={label}
      min={min}
      max={max}
      value={whole ? value : control.default}
      text={whole ? undefined : { short: `${text} s`, long: `${text} seconds` }}
      invalid={error !== null}
      onChange={onChange}
      tip={settingTip(label, `${min}–${max} seconds`)}
      describedBy={error ? errorId : undefined}
    />
  )
}

function SeedChip({ control, draft, onChange, error, errorId }: FieldProps<SeedControl>) {
  return (
    <NumberChip
      setting={{ key: 'seed', label: control.label, description: '', minimum: control.min, maximum: control.max }}
      invalid={error !== null}
      typed={{
        text: draft === undefined || draft === null ? null : String(draft),
        // Only an empty field is a random seed. Anything else is kept, with its error.
        onInput: (text, badInput) => onChange(text === '' && !badInput ? null : toDraft(text)),
        describedBy: error ? errorId : undefined,
      }}
    />
  )
}

function IntegerField({ control, draft, onChange, error, errorId }: FieldProps<IntegerControl>) {
  const id = useId()
  return (
    <BlockField label={control.unit ? `${control.label} (${control.unit})` : control.label} htmlFor={id}>
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        min={control.min}
        max={control.max}
        step={1}
        value={String(draft === undefined ? control.default : draft ?? '')}
        onChange={(e) => onChange(toDraft(e.target.value))}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        className="h-7 text-xs"
      />
      <FieldError id={errorId} message={error} />
    </BlockField>
  )
}
