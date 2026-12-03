'use client'

import { Settings } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { useRemoteConnection } from '@/lib/remote-comfyui/use-remote-connection'
import { cn } from '@/lib/utils'
import { ConnectionPanel } from './connection-panel'

/** Whether the saved pod answers. An address can be saved for a pod that is off. */
export type PodState = 'checking' | 'connected' | 'unreachable'

// Sized and tinted like the block's status badge next to it.
const BADGE: Record<PodState, { className: string; label: string }> = {
  checking: { className: 'bg-muted text-muted-foreground', label: 'Connecting…' },
  connected: { className: 'bg-success/20 text-success', label: 'Connected' },
  unreachable: { className: 'bg-destructive/20 text-destructive', label: "Can't connect" },
}

/** The connection in the block's header: its state, and a cog that opens a window to change or remove it. */
export function ConnectionMenu({ state }: { state: PodState }) {
  const { resource, save, clear } = useRemoteConnection()
  if (resource.kind !== 'ready' || !resource.data.configured) return null
  const { className, label } = BADGE[state]
  return (
    <>
      <Badge variant="outline" className={cn('text-3xs px-1.5 py-0', className)}>{label}</Badge>
      <Dialog>
        <DialogTrigger asChild>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="Manage connection" title="Manage connection">
            <Settings aria-hidden />
          </Button>
        </DialogTrigger>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Pod connection</DialogTitle>
            <DialogDescription>All Remote ComfyUI blocks use this pod.</DialogDescription>
          </DialogHeader>
          <ConnectionPanel connection={resource.data} save={save} clear={clear} />
        </DialogContent>
      </Dialog>
    </>
  )
}
