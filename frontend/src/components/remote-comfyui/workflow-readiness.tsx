'use client'

import { fetchReadiness } from '@/lib/remote-comfyui/api'
import type { MissingItem, Readiness } from '@/lib/remote-comfyui/types'
import { useResource, type Resource } from '@/lib/resource'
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

/** One workflow's readiness, checked once when mounted. Render it with
 * `key={workflowId}` and only while the workflow list is current, so a result
 * never shows for another workflow or from before a refresh. */
export function WorkflowReadiness({ workflowId }: { workflowId: string }) {
  const { resource } = useResource((signal) => fetchReadiness(workflowId, signal), [workflowId])
  return <ReadinessLine resource={resource} />
}

/** The line itself. While the workflow list refreshes it is shown as loading. */
export function ReadinessLine({ resource }: { resource: Resource<Readiness> }) {
  const { tone, text } = view(resource)
  return (
    <p role="status" data-testid="remote-readiness" className={cn('text-2xs break-words', tone)}>{text}</p>
  )
}
