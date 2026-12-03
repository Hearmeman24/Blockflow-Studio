'use client'

import { RefreshCw } from 'lucide-react'
import { AlertPanel } from '@/components/alert-panel'
import { EmptyState } from '@/components/empty-state'
import { BlockField } from '@/components/pipeline/block-field'
import { Button } from '@/components/ui/button'
import { ListSelect, ListSelectContent, ListSelectItem, ListSelectTrigger, ListSelectValue } from '@/components/ui/list-select'
import { Skeleton } from '@/components/ui/skeleton'
import type { MutationState } from '@/lib/mutation'
import type { WorkflowList } from '@/lib/remote-comfyui/types'
import type { Resource } from '@/lib/resource'
import { cn } from '@/lib/utils'
import { TemplateLink } from './template-link'
import { INCOMPLETE_LIST } from './use-workflows'

const FIX = 'Use a pod from a compatible template. If yours is from one and was already running, restart it to load its workflows.'

interface WorkflowPickerProps {
  list: Resource<WorkflowList>
  refreshState: MutationState
  /** The pod was read completely, and has no workflow the block can use. */
  noWorkflows: boolean
  value: string | null
  onChange: (id: string) => void
  onRefresh: () => void
}

/** The one problem with the list to show, if any. */
function problem(list: Resource<WorkflowList>, refreshState: MutationState): string | null {
  if (list.kind === 'error') return list.message
  if (refreshState.kind === 'error') return refreshState.message
  return list.kind === 'ready' && list.data.incomplete && refreshState.kind === 'idle' ? INCOMPLETE_LIST : null
}

export function WorkflowPicker({ list, refreshState, noWorkflows, value, onChange, onRefresh }: WorkflowPickerProps) {
  const busy = list.kind === 'loading' || refreshState.kind === 'pending'
  const message = problem(list, refreshState)
  return (
    <BlockField
      label="Workflow"
      hint="Edits made in ComfyUI don't carry over: the labelled version is what runs."
      action={(
        <Button type="button" variant="ghost" size="icon-xs" aria-label="Refresh workflows" disabled={busy} onClick={onRefresh}>
          <RefreshCw aria-hidden className={cn(busy && 'motion-safe:animate-spin')} />
        </Button>
      )}
    >
      {list.kind === 'loading' && <Skeleton className="h-7 w-full" />}
      {list.kind === 'ready' && (
        <Choices
          list={list.data}
          noWorkflows={noWorkflows}
          value={value}
          busy={busy}
          onChange={onChange}
          onRefresh={onRefresh}
        />
      )}
      {message && (
        <AlertPanel variant="error">
          <p>{message}</p>
          <Button type="button" variant="outline" size="xs" onClick={onRefresh}>Try again</Button>
        </AlertPanel>
      )}
    </BlockField>
  )
}

function Choices({ list, noWorkflows, value, busy, onChange, onRefresh }: {
  list: WorkflowList
  noWorkflows: boolean
  value: string | null
  busy: boolean
  onChange: (id: string) => void
  onRefresh: () => void
}) {
  const { workflows, incomplete } = list
  if (workflows.length === 0 && value === null) {
    if (!noWorkflows) return null // the problem says why; this may not be an empty pod
    return (
      <EmptyState
        className="py-4"
        title="No labelled workflows on this pod"
        description={FIX}
        action={(
          <div className="flex flex-col items-center gap-2">
            <TemplateLink />
            <Button type="button" variant="outline" size="xs" disabled={busy} onClick={onRefresh}>Check again</Button>
          </div>
        )}
      />
    )
  }

  const listed = workflows.find((w) => w.id === value)
  // In an incomplete list it may only be unread.
  const missing = value !== null && !listed ? `${value} (${incomplete ? 'not read' : 'not available'})` : null
  const select = (
    <ListSelect
      value={value}
      onValueChange={onChange}
      isValueUnavailable={(id) => !workflows.some((w) => w.id === id)}
      placeholder="Choose a workflow"
    >
      <ListSelectTrigger aria-label="Workflow">
        <ListSelectValue>{() => missing ?? listed?.title ?? 'Choose a workflow'}</ListSelectValue>
      </ListSelectTrigger>
      <ListSelectContent>
        {missing !== null && value !== null && (
          <ListSelectItem value={value} label={missing} unavailableReason="It was not found on this pod.">{missing}</ListSelectItem>
        )}
        {workflows.map((w) => (
          <ListSelectItem key={w.id} value={w.id} label={w.title}>{w.title}</ListSelectItem>
        ))}
      </ListSelectContent>
    </ListSelect>
  )
  if (!noWorkflows) return select
  return (
    <>
      {select}
      <AlertPanel variant="warning">
        <p>BlockFlow found no workflows it can use on this pod.</p>
        <p>{FIX}</p>
        <TemplateLink />
      </AlertPanel>
    </>
  )
}
