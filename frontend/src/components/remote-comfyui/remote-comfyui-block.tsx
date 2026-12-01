'use client'

/**
 * The Remote ComfyUI block: one shared pod connection, a labelled workflow
 * saved on that pod, the settings its manifest allows, and the run.
 *
 * Saved per block (`configKeys`): `workflow_id`, `prompt`,
 * `use_upstream_prompt`, `settings` (drafts by workflow id, then control name)
 * and `loras` (rows by workflow id): all that a run's check uses. The pod's address is never saved here. A saved workflow the pod does
 * not have stays selected, shown as not available.
 *
 * Everything read from a pod is in `WorkflowSection`, which a new connection
 * resets. The run is kept here, above it: a job stays on the pod it started on.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { AlertPanel } from '@/components/alert-panel'
import { BlockFooter } from '@/components/pipeline/block-footer'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import type { BlockComponentProps } from '@/lib/pipeline/registry'
import { useRunBlockers } from '@/lib/pipeline/run-blockers'
import type { RemoteConnection } from '@/lib/remote-comfyui/types'
import { useRemoteConnection } from '@/lib/remote-comfyui/use-remote-connection'
import type { Resource } from '@/lib/resource'
import { ConnectionMenu, type PodState } from './connection-menu'
import { ConnectionPanel } from './connection-panel'
import { RunStatus } from './run-status'
import { useRemoteRun } from './use-remote-run'
import { WorkflowSection, type RunPlan } from './workflow-section'

export const REMOTE_COMFYUI_CONFIG_KEYS = ['workflow_id', 'prompt', 'use_upstream_prompt', 'settings', 'loras'] as const

/** Why no workflow can be chosen yet, worded to follow the block's name. */
function connectionBlocker(resource: Resource<RemoteConnection>): string {
  switch (resource.kind) {
    case 'loading': return 'is still reading its pod connection'
    case 'error': return 'could not read its pod connection'
    case 'ready': break
    default: {
      const unknown: never = resource
      return unknown
    }
  }
  const { status } = resource.data
  switch (status) {
    case 'not_configured': return 'is not connected to a pod'
    case 'invalid': return 'needs its pod address again'
    case 'configured': return 'is still reading the workflows on the pod'
    default: {
      const unknown: never = status
      return unknown
    }
  }
}

export function RemoteComfyuiBlock(props: BlockComponentProps) {
  const { blockId, registerExecute, setHeaderActions, setOutputHint } = props
  const { resource, reread, save, clear } = useRemoteConnection()
  const runHandle = useRemoteRun(props)
  const [notice, setNotice] = useState<string | null>(null)
  const [podState, setPodState] = useState<PodState>('checking')
  const plan = useRef<RunPlan | null>(null)
  const setPlan = useCallback((next: RunPlan | null) => {
    plan.current = next
  }, [])

  const blocker = connectionBlocker(resource)
  useEffect(() => {
    registerExecute(async (inputs, signal) => {
      if (!plan.current) throw new Error(`Remote ComfyUI ${blocker}.`)
      const { request, refused } = plan.current.prepare(inputs)
      try {
        await runHandle.execute(request, signal)
      } catch (err) {
        throw refused(err)
      }
    })
  })

  // The menu reads the connection itself, so it is only sent again when its state changes.
  const configured = resource.kind === 'ready' && resource.data.configured
  useEffect(() => {
    setHeaderActions?.(configured ? <ConnectionMenu state={podState} /> : null)
  }, [setHeaderActions, configured, podState])
  useEffect(() => () => setHeaderActions?.(null), [setHeaderActions])

  const disconnected = resource.kind === 'ready' && !resource.data.configured
  useEffect(() => {
    if (disconnected) setOutputHint?.('')
  }, [disconnected, setOutputHint])

  let body: ReactNode
  let podKey: string | null = null
  switch (resource.kind) {
    case 'loading':
      body = <Skeleton className="h-7 w-full" />
      break
    case 'error':
      body = (
        <AlertPanel variant="error">
          <p>{resource.message}</p>
          <Button type="button" variant="outline" size="xs" onClick={() => void reread()}>Try again</Button>
        </AlertPanel>
      )
      break
    case 'ready':
      podKey = resource.data.key
      // Once connected, it is in the header (`ConnectionMenu`).
      body = resource.data.configured ? null : <ConnectionPanel connection={resource.data} save={save} clear={clear} />
      break
    default: {
      const unknown: never = resource
      body = unknown
    }
  }

  return (
    <div>
      {body}
      {podKey === null ? (
        <Blocked blockId={blockId} reason={blocker} />
      ) : (
        <WorkflowSection
          key={podKey}
          block={props}
          podKey={podKey}
          link={runHandle.link}
          reread={reread}
          notice={notice}
          setNotice={setNotice}
          setPlan={setPlan}
          setPodState={setPodState}
        />
      )}
      <RunStatus handle={runHandle} />
      {podKey !== null && <BlockFooter>The pod keeps charging until you stop it on RunPod.</BlockFooter>}
    </div>
  )
}

/** Without a pod the pipeline can't start, so an earlier block spends nothing. */
function Blocked({ blockId, reason }: { blockId: string; reason: string }) {
  useRunBlockers(blockId, [reason])
  return null
}
