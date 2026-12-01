'use client'

/**
 * A searchable list of the LoRAs on the pod, opened by `trigger`. The app has
 * no searchable select, so this joins the prompt library's popover with the
 * block picker's keyboard-driven list.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent } from '@/components/ui/popover'
import { MAX_LISTED_LORAS, searchLoras, type KnownLoras } from '@/lib/remote-comfyui/loras'
import { cn } from '@/lib/utils'

// A pod can have thousands; the search covers them all.
const MAX_OPTIONS = 100

interface LoraPickerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** A `PopoverTrigger`. */
  trigger: ReactNode
  known: KnownLoras | null
  /** Names other rows have. */
  taken: ReadonlySet<string>
  onPick: (name: string) => void
}

export function LoraPicker({ open, onOpenChange, trigger, known, taken, onPick }: LoraPickerProps) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {trigger}
      <PopoverContent
        align="start"
        aria-label="Choose a LoRA"
        // The canvas pans and zooms on drag and wheel; these classes exclude the popover.
        className="panningDisabled wheelDisabled w-96 max-w-[calc(100vw-1rem)] space-y-1.5 p-2"
        // Keys typed here belong to the popover, not to the block or canvas shortcuts.
        onKeyDown={(e: KeyboardEvent) => {
          if (e.key !== 'Escape') e.stopPropagation()
        }}
      >
        {known ? (
          <Options
            known={known}
            taken={taken}
            onPick={(name) => {
              onPick(name)
              onOpenChange(false)
            }}
          />
        ) : (
          <p className="text-muted-foreground text-2xs">The LoRAs on the pod are not known yet.</p>
        )}
      </PopoverContent>
    </Popover>
  )
}

function Options({ known, taken, onPick }: {
  known: KnownLoras
  taken: ReadonlySet<string>
  onPick: (name: string) => void
}) {
  const id = useId()
  const [query, setQuery] = useState('')
  const [position, setPosition] = useState(0)
  const found = searchLoras(known.names, query)
  const shown = found.slice(0, MAX_OPTIONS)
  // The arrow keys skip names that can't be picked.
  const free = shown.filter((name) => !taken.has(name))
  const at = Math.min(position, free.length - 1)
  const active = at >= 0 ? free[at] : null
  const optionId = (name: string) => `${id}-option-${shown.indexOf(name)}`

  const activeOption = useRef<HTMLLIElement>(null)
  useEffect(() => {
    activeOption.current?.scrollIntoView?.({ block: 'nearest' })
  }, [active])

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') setPosition(Math.min(free.length - 1, at + 1))
    else if (e.key === 'ArrowUp') setPosition(Math.max(0, at - 1))
    else if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
    else if (active !== null) onPick(active)
    e.preventDefault()
  }

  return (
    <>
      <Input
        role="combobox"
        aria-label="Search LoRAs"
        aria-expanded
        aria-autocomplete="list"
        aria-controls={`${id}-list`}
        aria-activedescendant={active === null ? undefined : optionId(active)}
        placeholder="Search LoRAs"
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value)
          setPosition(0)
        }}
        onKeyDown={onKeyDown}
        className="h-7 text-xs"
      />
      <ul id={`${id}-list`} role="listbox" aria-label="LoRAs on the pod" className="max-h-60 overflow-y-auto">
        {shown.map((name) => {
          const isTaken = taken.has(name)
          return (
            <li
              key={name}
              id={optionId(name)}
              ref={name === active ? activeOption : undefined}
              role="option"
              aria-selected={name === active}
              aria-disabled={isTaken || undefined}
              onClick={() => {
                if (!isTaken) onPick(name)
              }}
              onMouseMove={() => {
                if (!isTaken) setPosition(free.indexOf(name))
              }}
              className={cn(
                'text-2xs rounded-md px-1.5 py-1 break-all',
                isTaken ? 'text-muted-foreground' : 'cursor-pointer',
                name === active && 'bg-accent text-accent-foreground',
              )}
            >
              {name}
              {isTaken && <span className="text-3xs block">Already added</span>}
            </li>
          )
        })}
      </ul>
      {found.length === 0 && <p role="status" className="text-muted-foreground text-2xs">No LoRA matches.</p>}
      {found.length > shown.length && (
        <p className="text-muted-foreground text-3xs">
          {`Showing ${shown.length} of ${found.length}. Type to find others.`}
        </p>
      )}
      {known.truncated && (
        <p className="text-muted-foreground text-3xs">
          {`Only the first ${MAX_LISTED_LORAS} LoRAs are listed. The pod has more.`}
        </p>
      )}
    </>
  )
}
