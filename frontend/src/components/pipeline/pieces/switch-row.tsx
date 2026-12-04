'use client'

/**
 * A setting that is on or off: its label and a switch on one row. With
 * children it becomes a bordered section whose children show while it is on.
 * `disabled` greys the row out, and `hint` adds a muted line under it (why the
 * setting cannot be changed, or what it does).
 */
import type { ReactNode } from 'react'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

interface SwitchRowProps {
  label: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  /** Shown under the row while the switch is on. */
  children?: ReactNode
  /** The switch cannot be changed (and the row reads as muted). */
  disabled?: boolean
  /** A muted line under the row, shown whatever the state. */
  hint?: ReactNode
}

export function SwitchRow({ label, checked, onCheckedChange, children, disabled, hint }: SwitchRowProps) {
  const row = (
    <label className={cn('text-2xs flex items-center justify-between gap-2', disabled && 'text-muted-foreground')}>
      {label}
      <Switch size="sm" aria-label={label} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
    </label>
  )
  if (children === undefined && hint === undefined) return row
  return (
    <div className="space-y-1.5">
      {children !== undefined ? (
        <div className="border-border/60 space-y-2 rounded-md border px-3 py-2">
          {row}
          {checked && children}
        </div>
      ) : (
        row
      )}
      {hint !== undefined && <p className="text-muted-foreground text-3xs">{hint}</p>}
    </div>
  )
}