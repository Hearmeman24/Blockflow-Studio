'use client'

/**
 * One pod's workflows: the choice, its readiness, its fields and the run they
 * describe. Its React key is the connection's key, so nothing read from one
 * pod shows for another. The run itself is kept outside (`use-remote-run.ts`).
 */
import { useEffect } from 'react'
import { AlertPanel } from '@/components/alert-panel'
import { Button } from '@/components/ui/button'
import type { BlockComponentProps } from '@/lib/pipeline/registry'
import { useRunBlockers } from '@/lib/pipeline/run-blockers'
import { useRunPreflight } from '@/lib/pipeline/run-preflight'
import { useHeaderWarnings } from '@/lib/pipeline/use-header-warnings'
import { RemoteComfyuiError, validateRun } from '@/lib/remote-comfyui/api'
import { controlDraft, workflowSettings, type ControlDraft, type ControlDrafts } from '@/lib/remote-comfyui/controls'
import { loraErrors, type LoraRow } from '@/lib/remote-comfyui/loras'
import {
  buildRunCheck,
  buildRunRequest,
  checkProblems,
  kindWithArticle,
  loraField,
  runBlockers,
  splitIssues,
  type RunDraft,
  type RunLink,
} from '@/lib/remote-comfyui/run'
import type { RemoteInputKind, RemoteRunCheck, RemoteRunRequest, RemoteWorkflow } from '@/lib/remote-comfyui/types'
import { errorMessage } from '@/lib/resource'
import { useSessionState } from '@/lib/use-session-state'
import { FieldError } from './field-error'
import { LoraSection } from './lora-section'
import { PromptField, usePrompt } from './prompt-field'
import { useFieldIssues, type FieldValues } from './use-field-issues'
import { useLoraRows } from './use-lora-rows'
import { useWorkflows } from './use-workflows'
import { WorkflowControls } from './workflow-controls'
import { WorkflowPicker } from './workflow-picker'
import { WorkflowReadiness } from './workflow-readiness'

const NOT_STARTED = 'The run was not started.'

/** What a run of the pipeline asks this section for. */
export interface RunPlan {
  /**
   * The request for these inputs, or a thrown reason. `refused` shows what the
   * backend refused where it belongs, and returns the error for the block
   * card: only what is not shown anywhere else.
   */
  prepare: (inputs: Record<string, unknown>) => { request: RemoteRunRequest; refused: (err: unknown) => unknown }
}

interface WorkflowSectionProps {
  block: BlockComponentProps
  podKey: string
  link: RunLink
  reread: () => Promise<void>
  /** A run refused because the pod or workflow changed. Kept outside: it outlives a change of pod. */
  notice: string | null
  setNotice: (notice: string | null) => void
  setPlan: (plan: RunPlan | null) => void
}

export function WorkflowSection({ block, podKey, link, reread, notice, setNotice, setPlan }: WorkflowSectionProps) {
  const { blockId, inputs, hasUpstreamProducer, setHeaderWarnings, setOutputHint } = block
  const key = (name: string) => `block_${blockId}_${name}`
  const [workflowId, setWorkflowId] = useSessionState<string | null>(key('workflow_id'), null)
  const [settings, setSettings] = useSessionState<Record<string, ControlDrafts>>(key('settings'), {})
  const { rows, update: updateLoras } = useLoraRows(blockId, workflowId)
  const prompt = usePrompt(block)
  const workflows = useWorkflows({ podKey, workflowId, reread })
  const { list, refreshState, refresh, readiness, recheck, checkKey, report } = workflows

  const loaded = list.kind === 'ready'
  const workflow = loaded ? list.data.workflows.find((w) => w.id === workflowId) ?? null : null
  const drafts = workflow ? workflowSettings(settings, workflow.id) : {}
  const loraProblems = workflow?.loras ? loraErrors(rows, workflow.loras, workflows.loras) : null

  // While the list can't say which workflow it is, the last hint stays.
  const known = workflow !== null || (loaded && !list.data.incomplete)
  const outputKind = workflow?.output_kind ?? ''
  useEffect(() => {
    if (known) setOutputHint?.(outputKind)
  }, [known, outputKind, setOutputHint])

  useHeaderWarnings(setHeaderWarnings, loaded
    ? list.data.skipped.map(({ path, reason }, i) => ({ id: `skipped-${i}`, message: `Skipped ${path}: ${reason}` }))
    : [])

  const hasSource = (kind: RemoteInputKind) => inputs[kind] !== undefined || Boolean(hasUpstreamProducer?.(kind))
  useRunBlockers(blockId, runBlockers({
    list, refresh: refreshState, workflowId, readiness, drafts, hasSource, link,
    loraProblems: loraProblems
      ? [loraProblems.list, ...loraProblems.rows.flatMap((row) => [row.name, row.strength])].filter((m) => m !== null)
      : [],
    hasPrompt: prompt.fromUpstream || prompt.own.trim() !== '',
  }))

  const values = workflow ? fieldValues(workflow, drafts, rows, JSON.stringify([prompt.useUpstream, prompt.own])) : {}
  const issues = useFieldIssues(values)

  // What a request sent now is about: its answer may come after an edit.
  const draft: RunDraft | null = loaded && workflow ? { workflow, pod: list.data.pod, drafts, loras: rows } : null
  const current = draft && { draft, values, checkKey }

  const showRefusal = (err: unknown, sent: NonNullable<typeof current>): unknown => {
    if (!(err instanceof RemoteComfyuiError)) return err
    if (err.kind === 'not_ready' && err.readiness) {
      report(sent.checkKey, err.readiness)
      return new Error(`The pod is not ready. ${NOT_STARTED}`)
    }
    if (err.kind === 'changed') {
      setNotice(err.message)
      return new Error(NOT_STARTED)
    }
    if (err.issues.length === 0) return err
    const { fields, rest } = splitIssues(sent.draft.workflow, err.issues, sent.draft.loras)
    issues.apply(sent.values, fields)
    return new Error(rest.length > 0 ? rest.join(' ') : `${NOT_STARTED} Fix the marked fields.`)
  }

  useEffect(() => {
    setPlan({
      prepare: (fresh) => {
        if (!current) throw new Error('Choose a workflow that is on the connected pod.')
        const request = buildRunRequest({ ...current.draft, prompt: prompt.read(fresh), inputs: fresh })
        setNotice(null)
        issues.apply({}, {})
        return { request, refused: (err) => showRefusal(err, current) }
      },
    })
  })
  useEffect(() => () => setPlan(null), [setPlan])

  // Always registered: a run is refused if a check comes or goes while it is
  // checking. It changes only what is shown, never anything saved, which the
  // run would take for an edit. It returns every problem itself: a run blocker
  // it causes may not be set in time.
  useRunPreflight(blockId, async (signal) => {
    if (!current) return ['needs a workflow that is on the connected pod']
    let check: RemoteRunCheck
    try {
      check = buildRunCheck({ ...current.draft, prompt: prompt.fromUpstream ? null : prompt.own, hasSource })
    } catch (err) {
      return [`can't run: ${errorMessage(err).replace(/\.$/, '')}`]
    }
    try {
      const passed = await validateRun(check, signal)
      setNotice(null)
      issues.apply({}, {})
      report(current.checkKey, passed)
      return []
    } catch (err) {
      if (signal.aborted) throw err
      if (!(err instanceof RemoteComfyuiError)) return ["can't run: BlockFlow's backend did not answer the check"]
      showRefusal(err, current)
      return checkProblems(err)
    }
  })

  const refreshAfterChange = () => {
    setNotice(null)
    void reread()
    refresh()
  }

  return (
    <>
      <WorkflowPicker
        list={list}
        refreshState={refreshState}
        value={workflowId}
        onChange={setWorkflowId}
        onRefresh={refresh}
      />
      {notice && (
        <AlertPanel variant="warning">
          <p role="alert">{notice}</p>
          <Button type="button" variant="outline" size="xs" onClick={refreshAfterChange}>Refresh</Button>
        </AlertPanel>
      )}
      {workflows.showReadiness && <WorkflowReadiness readiness={readiness} onRecheck={recheck} />}
      {workflow && (
        <>
          <MediaNotes workflow={workflow} hasSource={hasSource} errorFor={issues.errorFor} />
          <PromptInput workflow={workflow} blockId={blockId} prompt={prompt} errorFor={issues.errorFor} />
          <WorkflowControls
            controls={workflow.controls}
            drafts={drafts}
            onChange={(name, draft: ControlDraft) => setSettings((prev) => ({
              ...prev, [workflow.id]: { ...workflowSettings(prev, workflow.id), [name]: draft },
            }))}
            serverError={(name) => issues.errorFor(`settings.${name}`)}
          />
          {workflow.loras && loraProblems && (
            <LoraSection
              limits={workflow.loras}
              rows={rows}
              update={updateLoras}
              known={workflows.loras}
              errors={loraProblems}
              serverError={issues.errorFor}
              // Without a current, complete list no check runs: read the list first.
              checking={workflows.showReadiness ? readiness.kind === 'loading' : refreshState.kind === 'pending'}
              onRefresh={workflows.showReadiness ? recheck : refresh}
            />
          )}
        </>
      )}
    </>
  )
}

/** Every field the backend can name, with a text that changes when its value does. */
function fieldValues(
  workflow: RemoteWorkflow,
  drafts: ControlDrafts,
  rows: readonly LoraRow[],
  prompt: string,
): FieldValues {
  const version = `${workflow.id} ${workflow.digest} `
  return Object.fromEntries([
    ...workflow.inputs.map((i) => [`inputs.${i.name}`, version + (i.kind === 'text' ? prompt : '')]),
    ...workflow.controls.map((c) => [`settings.${c.name}`, version + JSON.stringify(controlDraft(drafts, c.name) ?? null)]),
    ['loras', version + JSON.stringify(rows)],
    // Changing a row's name or strength clears the errors of both.
    ...rows.flatMap(({ id, name, strength }) => (['name', 'strength'] as const)
      .map((part) => [loraField(id, part), version + JSON.stringify([name, strength])])),
  ])
}

/** The files a block before this one must give, and what the backend said about them. */
function MediaNotes({ workflow, hasSource, errorFor }: {
  workflow: RemoteWorkflow
  hasSource: (kind: RemoteInputKind) => boolean
  errorFor: (field: string) => string | null
}) {
  return workflow.inputs.map((input) => {
    if (input.kind === 'text') return null
    const error = errorFor(`inputs.${input.name}`)
    if (error) return <FieldError key={input.name} id={`input-${input.name}-error`} message={error} />
    if (!input.required || hasSource(input.kind)) return null
    return (
      <p key={input.name} className="text-muted-foreground text-2xs">
        Needs {kindWithArticle(input.kind)} from a block before this one.
      </p>
    )
  })
}

function PromptInput({ workflow, blockId, prompt, errorFor }: {
  workflow: RemoteWorkflow
  blockId: string
  prompt: ReturnType<typeof usePrompt>
  errorFor: (field: string) => string | null
}) {
  const input = workflow.inputs.find((i) => i.kind === 'text')
  return input ? <PromptField blockId={blockId} prompt={prompt} error={errorFor(`inputs.${input.name}`)} /> : null
}
