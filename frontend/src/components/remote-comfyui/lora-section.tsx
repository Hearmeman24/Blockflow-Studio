'use client'

/** The LoRAs a run applies, in order: compact rows of a name and a strength. */
import { useId, useState, type KeyboardEvent } from 'react'
import { Plus, RefreshCw } from 'lucide-react'
import { ChipTooltip } from '@/components/chip-tooltip'
import { DeleteIconButton } from '@/components/delete-icon-button'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { PopoverTrigger } from '@/components/ui/popover'
import {
  MAX_LISTED_LORAS,
  newLora,
  readStrength,
  splitName,
  stepStrength,
  toStrengthDraft,
  type KnownLoras,
  type LoraErrors,
  type LoraRow,
  type LoraRowErrors,
} from '@/lib/remote-comfyui/loras'
import { loraField } from '@/lib/remote-comfyui/run'
import type { RemoteLoras } from '@/lib/remote-comfyui/types'
import { cn } from '@/lib/utils'
import { FieldError } from './field-error'
import { LoraPicker } from './lora-picker'

interface LoraSectionProps {
  limits: RemoteLoras
  rows: readonly LoraRow[]
  update: (change: (rows: LoraRow[]) => LoraRow[]) => void
  /** The last names a check read, also while a new one runs. Null before the first. */
  known: KnownLoras | null
  errors: LoraErrors
  /** What the backend said about a field's current value. */
  serverError: (field: string) => string | null
  checking: boolean
  onRefresh: () => void
}

export function LoraSection({ limits, rows, update, known, errors, serverError, checking, onRefresh }: LoraSectionProps) {
  const id = useId()
  return (
    <div role="group" aria-label="LoRAs" className="min-w-0 space-y-1.5">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <Label className="text-2xs">LoRAs</Label>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0"
          aria-label="Refresh LoRAs"
          aria-busy={checking}
          disabled={checking}
          onClick={onRefresh}
        >
          <RefreshCw aria-hidden className={cn(checking && 'motion-safe:animate-spin')} />
        </Button>
      </div>
      {rows.length > 0 && (
        <ul className="space-y-1">
          {rows.map((row, i) => (
            <Row
              key={row.id}
              row={row}
              position={i + 1}
              limits={limits}
              known={known}
              taken={new Set(rows.filter((other) => other.id !== row.id).map((other) => other.name))}
              errors={{
                name: errors.rows[i].name ?? serverError(loraField(row.id, 'name')),
                strength: errors.rows[i].strength ?? serverError(loraField(row.id, 'strength')),
              }}
              onChange={(change) => update((prev) => (
                prev.map((other) => (other.id === row.id ? { ...other, ...change } : other))
              ))}
              onRemove={() => update((prev) => prev.filter((other) => other.id !== row.id))}
            />
          ))}
        </ul>
      )}
      <FieldError id={`${id}-error`} message={errors.list ?? serverError('loras')} />
      {known?.names.length === 0 ? (
        <p className="text-muted-foreground text-2xs">No LoRAs on this pod.</p>
      ) : (
        <AddLora
          reason={addReason(limits, rows.length, known, checking)}
          known={known}
          taken={new Set(rows.map((row) => row.name))}
          onAdd={(name) => update((prev) => [...prev, newLora(name, limits.default)])}
        />
      )}
    </div>
  )
}

/** Why no LoRA can be added now. */
function addReason(limits: RemoteLoras, count: number, known: KnownLoras | null, checking: boolean): string | null {
  if (count >= limits.max) return `This workflow takes at most ${limits.max} LoRAs.`
  if (known) return null
  return checking ? 'Waiting for the LoRAs on the pod.' : 'The LoRAs on the pod could not be read.'
}

function AddLora({ reason, known, taken, onAdd }: {
  reason: string | null
  known: KnownLoras | null
  taken: ReadonlySet<string>
  onAdd: (name: string) => void
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  return (
    <div className="space-y-1">
      <LoraPicker
        open={open && reason === null}
        onOpenChange={setOpen}
        known={known}
        taken={taken}
        onPick={onAdd}
        trigger={(
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={reason !== null}
              aria-describedby={reason ? `${id}-reason` : undefined}
            >
              <Plus aria-hidden />Add LoRA
            </Button>
          </PopoverTrigger>
        )}
      />
      {reason && <p id={`${id}-reason`} className="text-muted-foreground text-3xs">{reason}</p>}
    </div>
  )
}

/** What to say after a name the pod's list does not have. */
function unlisted(name: string, known: KnownLoras | null): string | null {
  if (!known || known.names.includes(name)) return null
  return known.truncated ? `(not in the first ${MAX_LISTED_LORAS})` : '(not available)'
}

function Row({ row, position, limits, known, taken, errors, onChange, onRemove }: {
  row: LoraRow
  position: number
  limits: RemoteLoras
  known: KnownLoras | null
  taken: ReadonlySet<string>
  errors: LoraRowErrors
  onChange: (change: Partial<Pick<LoraRow, 'name' | 'strength'>>) => void
  onRemove: () => void
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const { start, end } = splitName(row.name)
  const note = unlisted(row.name, known)
  const read = readStrength(limits, row.strength)

  const onStep = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    e.preventDefault()
    onChange({ strength: stepStrength(limits, row.strength, e.key === 'ArrowUp' ? 1 : -1) })
  }

  return (
    <li className="space-y-0.5">
      <div className="flex min-w-0 items-center gap-1">
        <LoraPicker
          open={open}
          onOpenChange={setOpen}
          known={known}
          taken={taken}
          onPick={(name) => onChange({ name })}
          trigger={(
            <ChipTooltip tip={<span className="break-all">{row.name}</span>} suppressed={open}>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  aria-label={`LoRA ${position}: ${row.name}${note ? ` ${note}` : ''}`}
                  aria-invalid={errors.name ? true : undefined}
                  aria-describedby={errors.name ? `${id}-name` : undefined}
                  className="text-2xs h-7 min-w-0 flex-1 justify-start gap-0 px-2 font-normal"
                >
                  <span className="min-w-0 truncate whitespace-pre">{start}</span>
                  <span className="shrink-0 whitespace-pre">{end}</span>
                </Button>
              </PopoverTrigger>
            </ChipTooltip>
          )}
        />
        <Input
          // Text, not a number field: those lose a "-" while it is typed.
          type="text"
          role="spinbutton"
          aria-label={`Strength of LoRA ${position}`}
          aria-valuemin={limits.min}
          aria-valuemax={limits.max_strength}
          aria-valuenow={read.ok ? read.value : undefined}
          aria-invalid={errors.strength ? true : undefined}
          aria-describedby={errors.strength ? `${id}-strength` : undefined}
          autoComplete="off"
          value={String(row.strength)}
          onChange={(e) => onChange({ strength: toStrengthDraft(e.target.value) })}
          onKeyDown={onStep}
          className="h-7 w-14 shrink-0 px-1.5 text-xs"
        />
        <DeleteIconButton label={`Remove ${row.name}`} className="shrink-0" onClick={onRemove} />
      </div>
      {note && <p className="text-muted-foreground text-3xs">{note}</p>}
      <FieldError id={`${id}-name`} message={errors.name} />
      <FieldError id={`${id}-strength`} message={errors.strength} />
    </li>
  )
}
