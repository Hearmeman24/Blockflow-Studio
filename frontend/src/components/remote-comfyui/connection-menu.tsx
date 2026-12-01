'use client'

import { useState } from 'react'
import { Settings } from 'lucide-react'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useRemoteConnection } from '@/lib/remote-comfyui/use-remote-connection'
import { ConnectionPanel } from './connection-panel'

/** Whether the saved pod answers. An address can be saved for a pod that is off. */
export type PodState = 'checking' | 'connected' | 'unreachable'

const BADGE: Record<PodState, { variant: 'neutral' | 'success' | 'error'; label: string }> = {
  checking: { variant: 'neutral', label: 'Connecting…' },
  connected: { variant: 'success', label: 'Connected' },
  unreachable: { variant: 'error', label: "Can't connect" },
}

/** The connection in the block's header: its state, and a cog to change or remove it. */
export function ConnectionMenu({ state }: { state: PodState }) {
  const { resource, save, clear } = useRemoteConnection()
  const [open, setOpen] = useState(false)
  if (resource.kind !== 'ready' || !resource.data.configured) return null
  const { variant, label } = BADGE[state]
  return (
    <>
      <StatusBadge variant={variant}>{label}</StatusBadge>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="Manage connection" title="Manage connection">
            <Settings aria-hidden />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" aria-label="Connection" className="w-96 p-3">
          <ConnectionPanel connection={resource.data} save={save} clear={clear} />
        </PopoverContent>
      </Popover>
    </>
  )
}
