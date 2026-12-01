'use client'

import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { MissingItem, Readiness } from '@/lib/remote-comfyui/types'
import type { Resource } from '@/lib/resource'
import type { RemoteReadinessStatus } from '@/lib/status'
import { cn } from '@/lib/utils'

const MAX_NAMED = 12

function missingName(item: MissingItem): string {
  switch (item.kind) {
    case 'node': return item.name
    case 'model': return item.where ? `${item.name} (${item.where})` : item.name
    case 'option': return `${item.where ?? 'Option'} "${item.name}"`
    default: {
      const unknown: never = item.kind
      return unknown
    }
  }
}

function missingText(missing: MissingItem[]): string {
  const names = missing.slice(0, MAX_NAMED).map(missingName).join(', ')
  return missing.length > MAX_NAMED ? `${names} and ${missing.length - MAX_NAMED} more` : names
}

const VIEW: Record<RemoteReadinessStatus, { tone: string; text: (r: Readiness | null) => string }> = {
  checking: { tone: 'text-muted-foreground', text: () => 'Checking…' },
  ready: { tone: 'text-success', text: () => 'Ready' },
  missing: { tone: 'text-warning', text: (r) => `Missing: ${missingText(r?.missing ?? [])}` },
  cannot_connect: { tone: 'text-destructive', text: (r) => r?.message ?? "Can't connect" },
  unavailable: { tone: 'text-warning', text: (r) => r?.message ?? 'This workflow is not available.' },
}

function view(resource: Resource<Readiness>): { tone: string; text: string } {
  switch (resource.kind) {
    case 'loading': return { tone: VIEW.checking.tone, text: VIEW.checking.text(null) }
    case 'error': return { tone: 'text-destructive', text: resource.message }
    case 'ready': {
      const { tone, text } = VIEW[resource.data.status]
      return { tone, text: text(resource.data) }
    }
    default: {
      const unknown: never = resource
      return unknown
    }
  }
}

/**
 * Why the chosen workflow can't run now, with a way to check again (models may
 * still be downloading). When nothing is wrong, only screen readers get it.
 */
export function WorkflowReadiness({ readiness, onRecheck }: { readiness: Resource<Readiness>; onRecheck: () => void }) {
  const { tone, text } = view(readiness)
  const quiet = readiness.kind === 'loading'
    || (readiness.kind === 'ready' && (readiness.data.status === 'ready' || readiness.data.status === 'checking'))
  if (quiet) return <p role="status" data-testid="remote-readiness" className="sr-only">{text}</p>
  return (
    <div className="flex min-w-0 items-center justify-between gap-2">
      <p role="status" data-testid="remote-readiness" className={cn('text-2xs min-w-0 break-words', tone)}>{text}</p>
      {readiness.kind === 'error' ? (
        <Button type="button" variant="outline" size="xs" className="shrink-0" onClick={onRecheck}>Try again</Button>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0"
          aria-label="Check readiness again"
          onClick={onRecheck}
        >
          <RefreshCw aria-hidden />
        </Button>
      )}
    </div>
  )
}
