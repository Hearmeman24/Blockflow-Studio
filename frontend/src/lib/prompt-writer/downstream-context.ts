/**
 * The two facts the Prompt Writer can learn from its downstream consumers —
 * `{duration}` (video modes) and `{aspect_ratio}` (video and image modes) —
 * resolved from one of three consumer families:
 *
 * - a ledger generation block (Text to Video and friends): the catalog's
 *   ModeSpec for the block's saved provider, model and params, exactly like
 *   `lib/byok/downstream-limits.ts` does for media limits;
 * - a Remote ComfyUI block: the labelled workflow's controls, read from the
 *   pod's read-only workflow list, with the user's drafts on top;
 * - any other block that opts in with `contextFacts` on its BlockDef: the two
 *   facts are read from the block's own session state, with the declared
 *   defaults when nothing valid is stored.
 *
 * Pure; the hook that finds the consumers is `use-downstream-context.ts`.
 * The knob set is exactly these two (v1, per the product decision); nothing
 * else about a consumer enters the request.
 */
import { findModel, getModeSpec, modeName, modelAvailability } from '@/lib/byok/catalog'
import { generationBlockConfig, resolveGenerationSelection } from '@/lib/byok/generation-blocks'
import { displayValue, type ParamState } from '@/lib/byok/params'
import type { ProviderCatalog, SettingValue } from '@/lib/byok/types'
import type { ContextFact } from '@/lib/pipeline/registry'
import { controlDraft, readControl, workflowSettings } from '@/lib/remote-comfyui/controls'
import type { RemoteControl, RemoteWorkflow } from '@/lib/remote-comfyui/types'

export const CONTEXT_KNOBS = ['duration', 'aspect_ratio'] as const
export type ContextKnob = (typeof CONTEXT_KNOBS)[number]

/** The in-prompt token each knob inserts into the user prompt. */
export const CONTEXT_TOKENS: Record<ContextKnob, string> = {
  duration: '{duration}',
  aspect_ratio: '{aspect_ratio}',
}

export const CONTEXT_LABELS: Record<ContextKnob, string> = {
  duration: 'Duration',
  aspect_ratio: 'Aspect ratio',
}

/** One knob's state on one consumer: the effective value, or why there is none. */
export interface KnobState {
  available: boolean
  /** The effective value: the stored choice, else the ledger default or the control's default. Null when unavailable. */
  value: SettingValue
  /** Duration only: the value the provider decides itself ("auto"). */
  auto: boolean
  /** Why the knob is unavailable, or null. */
  reason: string | null
}

export interface DownstreamFacts {
  blockId: string
  family: 'generation' | 'remoteComfyui' | 'declared'
  /** The block type, e.g. "textToVideo" or "remoteComfyui". */
  type: string
  /** The block's own label, or its type's label. */
  label: string
  /** What the consumer runs: "Seedance 2 · Text to Video" or the workflow title; null when nothing is chosen. */
  summary: string | null
  knobs: Record<ContextKnob, KnobState>
}

/** A downstream consumer as the pipeline reports it. */
export interface ContextConsumer {
  blockId: string
  type: string
  label: string
}

function unavailable(reason: string): KnobState {
  return { available: false, value: null, auto: false, reason }
}

// ---- ledger generation blocks ----

/** The saved `params` as a ParamState; anything unparseable counts as unset (the ledger default shows). */
function paramsOf(stored: ParamState | null | undefined): ParamState {
  if (!stored || typeof stored !== 'object') return { duration: null, resolution: null, aspect_ratio: null, settings: {} }
  return {
    duration: typeof stored.duration === 'number' ? stored.duration : null,
    resolution: typeof stored.resolution === 'string' ? stored.resolution : null,
    aspect_ratio: typeof stored.aspect_ratio === 'string' ? stored.aspect_ratio : null,
    settings: stored.settings && typeof stored.settings === 'object' ? stored.settings : {},
  }
}

export interface LedgerSelection {
  provider: string | null
  model: string | null
  params: ParamState | null
}

export function computeLedgerFacts(
  catalog: ProviderCatalog,
  consumer: ContextConsumer,
  selection: LedgerSelection,
): DownstreamFacts {
  const config = generationBlockConfig(consumer.type)
  const base = { blockId: consumer.blockId, family: 'generation' as const, type: consumer.type, label: consumer.label }
  if (!config) {
    const reason = `${consumer.label} is not a generation block.`
    return { ...base, summary: null, knobs: { duration: unavailable(reason), aspect_ratio: unavailable(reason) } }
  }
  const { mode } = config
  const { provider, model } = resolveGenerationSelection(catalog, mode, selection.provider, selection.model, config.models)
  const params = paramsOf(selection.params)
  const modelName = (model && findModel(catalog, model)?.name) || model || consumer.label
  const spec = provider && model ? getModeSpec(catalog, provider, model, mode, params.settings) : null
  if (!spec) {
    const why = provider && model ? modelAvailability(catalog, model, provider, mode).reason : null
    const reason = why ? `${why}.` : `${consumer.label} has no model selected.`
    return { ...base, summary: null, knobs: { duration: unavailable(reason), aspect_ratio: unavailable(reason) } }
  }
  const duration = spec.duration
    ? {
      available: true,
      value: displayValue(spec, params, 'duration'),
      auto: spec.duration.auto_value !== null && displayValue(spec, params, 'duration') === spec.duration.auto_value,
      reason: null,
    }
    : unavailable(`${modelName} has no duration control.`)
  const aspect = spec.aspect_ratios
    ? { available: true, value: displayValue(spec, params, 'aspect_ratio'), auto: false, reason: null }
    : unavailable(`${modelName} has no aspect ratio control.`)
  return {
    ...base,
    summary: `${modelName} · ${modeName(catalog, mode)}`,
    knobs: { duration, aspect_ratio: aspect },
  }
}

// ---- Remote ComfyUI ----

export const REMOTE_UNREADABLE_REASON = 'Could not read the workflow list from the pod.'

const DURATION_NAME = /duration/i
const ASPECT_NAME = /aspect/i
const RATIO_OPTION = /^\d+:\d+$/

/** A control that carries a value: an integer or a select (never a seed). */
type ValuedControl = Extract<RemoteControl, { default: unknown }>

/**
 * Which of a workflow's controls carries each fact. A control whose name or
 * label says it ("Duration", "aspect ratio") wins; otherwise duration is the
 * first integer control measured in seconds, and aspect ratio the first select
 * offering a "16:9"-style option. First match in the workflow's order.
 */
const named = (re: RegExp) => (c: RemoteControl): c is ValuedControl => c.type !== 'seed' && (re.test(c.name) || re.test(c.label))

export function findDurationControl(controls: readonly RemoteControl[]): ValuedControl | null {
  return controls.find(named(DURATION_NAME))
    ?? controls.find((c): c is ValuedControl => c.type === 'integer' && c.unit === 's')
    ?? null
}

export function findAspectControl(controls: readonly RemoteControl[]): ValuedControl | null {
  return controls.find(named(ASPECT_NAME))
    ?? controls.find((c): c is ValuedControl => c.type === 'select' && c.options.some((o) => RATIO_OPTION.test(o)))
    ?? null
}

export interface RemoteSelection {
  workflowId: string | null
  /** The block's saved `settings`: a drafts map by workflow id (`workflowSettings`). */
  settings: unknown
}

/** `workflows` is the pod's read-only workflow list, or null when it could not be read. */
export function computeRemoteFacts(
  consumer: ContextConsumer,
  selection: RemoteSelection,
  workflows: RemoteWorkflow[] | null,
): DownstreamFacts {
  const base = { blockId: consumer.blockId, family: 'remoteComfyui' as const, type: consumer.type, label: consumer.label }
  const { workflowId, settings } = selection
  const knob = (control: ValuedControl | null, missing: string): KnobState => {
    if (!control) return unavailable(missing)
    const draft = controlDraft(workflowSettings(settings, workflowId ?? ''), control.name)
    const read = readControl(control, draft)
    return read.ok
      ? { available: true, value: read.value, auto: false, reason: null }
      : { available: false, value: draft ?? control.default, auto: false, reason: read.message }
  }
  if (!workflows) {
    const both = unavailable(REMOTE_UNREADABLE_REASON)
    return { ...base, summary: null, knobs: { duration: both, aspect_ratio: both } }
  }
  if (!workflowId) {
    const reason = `Choose a workflow in ${consumer.label}.`
    return { ...base, summary: null, knobs: { duration: unavailable(reason), aspect_ratio: unavailable(reason) } }
  }
  const workflow = workflows.find((w) => w.id === workflowId)
  if (!workflow) {
    const reason = `The workflow saved in ${consumer.label} is not in the pod list.`
    return { ...base, summary: null, knobs: { duration: unavailable(reason), aspect_ratio: unavailable(reason) } }
  }
  return {
    ...base,
    summary: workflow.title,
    knobs: {
      duration: knob(findDurationControl(workflow.controls), `${workflow.title} has no duration control.`),
      aspect_ratio: knob(findAspectControl(workflow.controls), `${workflow.title} has no aspect ratio control.`),
    },
  }
}

// ---- blocks that declare their facts (BlockDef.contextFacts) ----

/**
 * A consumer that opts in with `contextFacts` on its BlockDef: each knob's
 * value is read from the block's own session state (`block_<id>_<key>`, then
 * `path` into the parsed value), falling back to the declared default when
 * nothing valid is stored. An undeclared knob is unavailable with its reason.
 */
export function computeDeclaredFacts(
  consumer: ContextConsumer,
  contextFacts: Partial<Record<ContextKnob, ContextFact>>,
  /** The parsed session value of each declared key, by key name. */
  stored: Record<string, unknown>,
): DownstreamFacts {
  const base = { blockId: consumer.blockId, family: 'declared' as const, type: consumer.type, label: consumer.label }
  const knob = (name: ContextKnob): KnobState => {
    const decl = contextFacts[name]
    const label = CONTEXT_LABELS[name].toLowerCase()
    if (!decl) return unavailable(`${consumer.label} does not expose ${label}.`)
    const container = stored[decl.key]
    const raw = decl.path
      ? decl.path.split('.').reduce<unknown>(
        (value, part) => (value && typeof value === 'object' ? (value as Record<string, unknown>)[part] : undefined),
        container,
      )
      : container
    if (name === 'duration') {
      if (typeof raw === 'number' && Number.isFinite(raw)) return { available: true, value: raw, auto: false, reason: null }
    } else if (typeof raw === 'string' && raw !== '') {
      return { available: true, value: raw, auto: false, reason: null }
    }
    if (decl.default !== undefined) return { available: true, value: decl.default, auto: false, reason: null }
    return unavailable(`${consumer.label} has no ${label} set.`)
  }
  return { ...base, summary: null, knobs: { duration: knob('duration'), aspect_ratio: knob('aspect_ratio') } }
}

// ---- display, substitution and the preamble ----

/** The value as the row shows it: "15 s", "auto", "4:3". */
export function knobDisplay(knob: ContextKnob, state: KnobState): string {
  if (state.auto) return 'auto'
  if (knob === 'duration' && typeof state.value === 'number') return `${state.value} s`
  return String(state.value)
}

/** The value as the prompt gets it: "15 seconds", "auto", "4:3". */
export function knobSubstitution(knob: ContextKnob, state: KnobState): string {
  if (state.auto) return 'auto'
  if (knob === 'duration' && typeof state.value === 'number') return `${state.value} seconds`
  return String(state.value)
}

/**
 * Replace each token whose knob has an available value with its humanised
 * value. Any other `{...}` text — an unavailable knob, a token this block does
 * not know — stays literal.
 */
export function substituteContextTokens(
  text: string,
  states: Partial<Record<ContextKnob, KnobState>>,
): string {
  let next = text
  for (const knob of CONTEXT_KNOBS) {
    const state = states[knob]
    if (state?.available) next = next.replaceAll(CONTEXT_TOKENS[knob], knobSubstitution(knob, state))
  }
  return next
}

/**
 * The delimited preamble the run appends to the user prompt for the switched-on
 * facts the consumer can provide; null when there are none.
 */
export function contextPreamble(facts: DownstreamFacts | null, on: Record<ContextKnob, boolean>): string | null {
  if (!facts) return null
  const lines = CONTEXT_KNOBS
    .filter((knob) => on[knob] && facts.knobs[knob].available)
    .map((knob) => `- ${CONTEXT_LABELS[knob]}: ${knobSubstitution(knob, facts.knobs[knob])}`)
  if (lines.length === 0) return null
  return `\n\n[Downstream generation settings]\n${lines.join('\n')}\nWrite content that fits these limits.`
}

/** What the saved result was written for: the consumer and both effective values, for the "Out of date" badge. */
export function contextSignature(facts: DownstreamFacts | null): string {
  if (!facts) return 'none'
  return `${facts.blockId}|${facts.knobs.duration.value}|${facts.knobs.aspect_ratio.value}`
}

// ---- the saved state (config key `downstream_context`) ----

export interface DownstreamContextState {
  /** The picked consumer's block id; null until the user picks one (or with a single consumer, whose knobs show anyway). */
  consumer: string | null
  /** Which facts the run appends to the request. Default off: nothing enters unless the user switches it on. */
  facts: Record<ContextKnob, boolean>
}

export const DEFAULT_DOWNSTREAM_CONTEXT: DownstreamContextState = Object.freeze({
  consumer: null,
  facts: Object.freeze({ duration: false, aspect_ratio: false }),
}) as DownstreamContextState

/** Any saved `downstream_context` value (current, missing or garbage) to valid state. */
export function normalizeDownstreamContext(raw: unknown): DownstreamContextState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_DOWNSTREAM_CONTEXT, facts: { ...DEFAULT_DOWNSTREAM_CONTEXT.facts } }
  const r = raw as Record<string, unknown>
  const facts = r.facts && typeof r.facts === 'object' && !Array.isArray(r.facts) ? (r.facts as Record<string, unknown>) : {}
  return {
    consumer: typeof r.consumer === 'string' && r.consumer ? r.consumer : null,
    facts: {
      duration: facts.duration === true,
      aspect_ratio: facts.aspect_ratio === true,
    },
  }
}