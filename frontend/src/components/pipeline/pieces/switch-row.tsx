'use client'

/**
 * A setting that is on or off: its label and a switch on one row. With
 * children it becomes a bordered section whose children show while it is on.
 */
import type { ReactNode } from 'react'
import { Switch } from '@/components/ui/switch'

interface SwitchRowProps {
  label: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  /** Shown under the row while the switch is on. */
  children?: ReactNode
}

export function SwitchRow({ label, checked, onCheckedChange, children }: SwitchRowProps) {
  const row = (
    <label className="text-2xs flex items-center justify-between gap-2">
      {label}
      <Switch size="sm" aria-label={label} checked={checked} onCheckedChange={onCheckedChange} />
    </label>
  )
  if (children === undefined) return row
  return (
    <div className="border-border/60 space-y-2 rounded-md border px-3 py-2">
      {row}
      {checked && children}
    </div>
  )
}
