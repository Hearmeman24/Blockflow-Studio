'use client'

/**
 * The Remote ComfyUI block: one shared pod connection, a labelled workflow
 * saved on that pod, and the settings its manifest allows.
 *
 * Saved per block (`configKeys`): `workflow_id`, `prompt`,
 * `use_upstream_prompt` and `settings` (drafts by workflow id, then control
 * name). The pod's address is never saved here. A saved workflow the pod does
 * not have stays selected, shown as not available.
 */
import { useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { AlertPanel } from '@/components/alert-panel'
import { EmptyState } from '@/components/empty-state'
import { BlockField } from '@/components/pipeline/block-field'
import { PromptLibraryButton } from '@/components/prompt-library/prompt-library-button'
import { Button } from '@/components/ui/button'
import { ListSelect, ListSelectContent, ListSelectItem, ListSelectTrigger, ListSelectValue } from '@/components/ui/list-select'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { initialSeenSource, nextUpstreamChoice } from '@/lib/byok/upstream-prompt-choice'
import { useMutation, type MutationState } from '@/lib/mutation'
import { toText } from '@/lib/pipeline/block-utils'
import { useOptionalPipeline } from '@/lib/pipeline/pipeline-context'
import type { BlockComponentProps } from '@/lib/pipeline/registry'
import { useRunBlockers } from '@/lib/pipeline/run-blockers'
import { useHeaderWarnings } from '@/lib/pipeline/use-header-warnings'
import { fetchWorkflows } from '@/lib/remote-comfyui/api'
import { workflowSettings, type ControlDraft, type ControlDrafts } from '@/lib/remote-comfyui/controls'
import type { RemoteWorkflow, WorkflowList } from '@/lib/remote-comfyui/types'
import { useRemoteConnection } from '@/lib/remote-comfyui/use-remote-connection'
import { useResource, type Resource } from '@/lib/resource'
import { useSessionState } from '@/lib/use-session-state'
import { cn } from '@/lib/utils'
import { ConnectionPanel } from './connection-panel'
import { WorkflowControls } from './workflow-controls'
import { ReadinessLine, WorkflowReadiness } from './workflow-readiness'

export const REMOTE_COMFYUI_CONFIG_KEYS = ['workflow_id', 'prompt', 'use_upstream_prompt', 'settings'] as const

// Also a run blocker, so an earlier block spends nothing on a run that would fail here.
const CANNOT_RUN = "can't run workflows yet"
const RUN_BLOCKERS = [CANNOT_RUN]

export function RemoteComfyuiBlock(props: BlockComponentProps) {
  const { registerExecute, setOutputHint } = props
  const { resource, retry, save, clear } = useRemoteConnection()

  useEffect(() => {
    registerExecute(async () => {
      throw new Error(`Remote ComfyUI ${CANNOT_RUN}. Nothing was sent to the pod.`)
    })
  }, [registerExecute])
  useRunBlockers(props.blockId, RUN_BLOCKERS)

  const disconnected = resource.kind === 'ready' && !resource.data.connection.configured
  useEffect(() => {
    if (disconnected) setOutputHint?.('')
  }, [disconnected, setOutputHint])

  switch (resource.kind) {
    case 'loading':
      return <div><Skeleton className="h-7 w-full" /></div>
    case 'error':
      return (
        <div>
          <AlertPanel variant="error">
            <p>{resource.message}</p>
            <Button type="button" variant="outline" size="xs" onClick={retry}>Try again</Button>
          </AlertPanel>
        </div>
      )
    case 'ready': {
      const { connection, revision } = resource.data
      return (
        <div>
          <ConnectionPanel connection={connection} save={save} clear={clear} />
          {/* A new key for each saved address: nothing read from one pod shows for another. */}
          {connection.configured && <WorkflowSection key={revision} {...props} />}
        </div>
      )
    }
    default: {
      const unknown: never = resource
      return unknown
    }
  }
}

function WorkflowSection(props: BlockComponentProps) {
  const { blockId, inputs, hasUpstreamProducer, setHeaderWarnings, setOutputHint } = props
  const key = (name: string) => `block_${blockId}_${name}`
  const { resource, retry, refresh } = useResource(fetchWorkflows, [])
  // A refresh keeps the list and the fields on screen; `retry` is for a first load that failed.
  const refreshing = useMutation(refresh)
  const [workflowId, setWorkflowId] = useSessionState<string | null>(key('workflow_id'), null)
  const [settings, setSettings] = useSessionState<Record<string, ControlDrafts>>(key('settings'), {})

  const loaded = resource.kind === 'ready'
  const workflow = loaded ? resource.data.workflows.find((w) => w.id === workflowId) ?? null : null
  // While the list is loading or can't be read, the last hint stays.
  const outputKind = workflow?.output_kind ?? ''
  useEffect(() => {
    if (loaded) setOutputHint?.(outputKind)
  }, [loaded, outputKind, setOutputHint])

  useHeaderWarnings(setHeaderWarnings, loaded
    ? resource.data.skipped.map(({ path, reason }, i) => ({ id: `skipped-${i}`, message: `Skipped ${path}: ${reason}` }))
    : [])

  const setDraft = (id: string, name: string, draft: ControlDraft) => setSettings((prev) => ({
    ...prev, [id]: { ...workflowSettings(prev, id), [name]: draft },
  }))
  const neededMedia = (workflow?.inputs ?? []).filter((input) => (
    input.required && input.kind !== 'text' && inputs[input.kind] === undefined && !hasUpstreamProducer?.(input.kind)
  ))

  return (
    <>
      <WorkflowPicker
        resource={resource}
        refreshState={refreshing.state}
        value={workflowId}
        onChange={setWorkflowId}
        onRefresh={loaded ? () => void refreshing.run() : retry}
      />
      {loaded && workflowId !== null && <CurrentReadiness refreshState={refreshing.state} workflowId={workflowId} />}
      {neededMedia.map((input) => (
        <p key={input.name} className="text-muted-foreground text-2xs">
          Needs {input.kind === 'video' ? 'a' : 'an'} {input.kind}{input.kind === 'audio' ? ' file' : ''} from a block before this one.
        </p>
      ))}
      {workflow?.inputs.some((input) => input.kind === 'text') && <PromptField {...props} />}
      {workflow && (
        <WorkflowControls
          controls={workflow.controls}
          drafts={workflowSettings(settings, workflow.id)}
          onChange={(name, draft) => setDraft(workflow.id, name, draft)}
        />
      )}
    </>
  )
}

/**
 * The check is mounted only while the list is current. A refresh unmounts it,
 * which drops its result and any answer on its way; a refresh that succeeds
 * mounts it again, which checks once. After a failed one, the picker shows the error.
 */
function CurrentReadiness({ refreshState, workflowId }: { refreshState: MutationState; workflowId: string }) {
  switch (refreshState.kind) {
    case 'idle': return <WorkflowReadiness key={workflowId} workflowId={workflowId} />
    case 'pending': return <ReadinessLine resource={{ kind: 'loading' }} />
    case 'error': return null
    default: {
      const unknown: never = refreshState
      return unknown
    }
  }
}

interface WorkflowPickerProps {
  resource: Resource<WorkflowList>
  refreshState: MutationState
  value: string | null
  onChange: (id: string) => void
  onRefresh: () => void
}

function WorkflowPicker({ resource, refreshState, value, onChange, onRefresh }: WorkflowPickerProps) {
  const busy = resource.kind === 'loading' || refreshState.kind === 'pending'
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
      <WorkflowChoices resource={resource} busy={busy} value={value} onChange={onChange} onRefresh={onRefresh} />
      {refreshState.kind === 'error' && <ListError message={refreshState.message} onRetry={onRefresh} />}
    </BlockField>
  )
}

function ListError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <AlertPanel variant="error">
      <p>{message}</p>
      <Button type="button" variant="outline" size="xs" onClick={onRetry}>Try again</Button>
    </AlertPanel>
  )
}

function WorkflowChoices({ resource, busy, value, onChange, onRefresh }: Omit<WorkflowPickerProps, 'refreshState'> & {
  busy: boolean
}) {
  switch (resource.kind) {
    case 'loading':
      return <Skeleton className="h-7 w-full" />
    case 'error':
      return <ListError message={resource.message} onRetry={onRefresh} />
    case 'ready': {
      const { workflows } = resource.data
      if (workflows.length === 0 && value === null) {
        return (
          <EmptyState
            className="py-4"
            title="No labelled workflows on this pod"
            description="Save a workflow made for BlockFlow in ComfyUI, then check again."
            action={<Button type="button" variant="outline" size="xs" disabled={busy} onClick={onRefresh}>Check again</Button>}
          />
        )
      }
      return <WorkflowSelect workflows={workflows} value={value} onChange={onChange} />
    }
    default: {
      const unknown: never = resource
      return unknown
    }
  }
}

function WorkflowSelect({ workflows, value, onChange }: {
  workflows: RemoteWorkflow[]
  value: string | null
  onChange: (id: string) => void
}) {
  const gone = value !== null && !workflows.some((w) => w.id === value) ? `${value} (not available)` : null
  const shown = gone ?? workflows.find((w) => w.id === value)?.title ?? 'Choose a workflow'
  return (
    <ListSelect
      value={value}
      onValueChange={onChange}
      isValueUnavailable={(id) => !workflows.some((w) => w.id === id)}
      placeholder="Choose a workflow"
    >
      <ListSelectTrigger aria-label="Workflow">
        <ListSelectValue>{() => shown}</ListSelectValue>
      </ListSelectTrigger>
      <ListSelectContent>
        {gone !== null && value !== null && (
          <ListSelectItem value={value} label={gone} unavailableReason="Not available on this pod.">{gone}</ListSelectItem>
        )}
        {workflows.map((w) => (
          <ListSelectItem key={w.id} value={w.id} label={w.title}>{w.title}</ListSelectItem>
        ))}
      </ListSelectContent>
    </ListSelect>
  )
}

/** The prompt, with the same upstream switch as the generation blocks (`use-generation-block.ts`). */
function PromptField({ blockId, inputs, hasUpstreamProducer }: BlockComponentProps) {
  const choiceKey = `block_${blockId}_use_upstream_prompt`
  const [hadStoredChoice] = useState(() => {
    try {
      return sessionStorage.getItem(choiceKey) !== null
    } catch {
      return true
    }
  })
  const [prompt, setPrompt] = useSessionState(`block_${blockId}_prompt`, '')
  const [useUpstream, setUseUpstream] = useSessionState(choiceKey, false)
  const pipeline = useOptionalPipeline()

  const hasUpstream = Boolean(hasUpstreamProducer?.('text')) || Boolean(toText(inputs.text).trim())
  const seen = useRef(initialSeenSource(hadStoredChoice, hasUpstream))
  useEffect(() => {
    const had = seen.current
    if (had === hasUpstream) return
    seen.current = hasUpstream
    setUseUpstream((current) => nextUpstreamChoice(current, had, hasUpstream))
  }, [hasUpstream, setUseUpstream])

  const id = `${blockId}-prompt`
  const upstreamSwitch = (
    <Switch size="sm" aria-label="Use the upstream prompt" checked={useUpstream} onCheckedChange={setUseUpstream} />
  )

  if (useUpstream && hasUpstream) {
    const source = (pipeline?.getPortSources(blockId, 'text') ?? [])
      .map((p) => `${p.blockIndex + 1} · ${p.blockLabel}`).join(', ')
    return (
      <BlockField label="Prompt">
        <div className="text-2xs flex min-w-0 items-center justify-between gap-2">
          <span className="text-muted-foreground min-w-0 truncate">Uses the prompt from {source || 'the upstream block'}</span>
          {upstreamSwitch}
        </div>
      </BlockField>
    )
  }
  return (
    <BlockField
      label="Prompt"
      htmlFor={id}
      action={<PromptLibraryButton type="generation" value={prompt} onChange={setPrompt} />}
    >
      {hasUpstream && (
        <label className="text-2xs flex items-center justify-between gap-2">
          Use the upstream prompt
          {upstreamSwitch}
        </label>
      )}
      <Textarea id={id} value={prompt} onChange={(e) => setPrompt(e.target.value)} className="min-h-20 text-xs" />
    </BlockField>
  )
}
