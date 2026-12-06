import { type ComponentType } from 'react'
import type { BlockRole } from './block-role'
import type { BlockStatus } from '@/lib/status'

// ---- Port System ----

/** Open string type — any string is a valid port kind. Well-known constants below. */
export type PortKind = string & {}

export const PORT_TEXT: PortKind = 'text'
/** @deprecated Use PORT_TEXT. Kept as a backward-compatible alias. */
export const PORT_PROMPT: PortKind = 'prompt'
export const PORT_VIDEO: PortKind = 'video'
export const PORT_IMAGE: PortKind = 'image'
export const PORT_AUDIO: PortKind = 'audio'
export const PORT_METADATA: PortKind = 'metadata'

const PORT_KIND_ALIASES: Record<string, PortKind> = {
  [PORT_PROMPT]: PORT_TEXT,
}

export function canonicalizePortKind(kind: PortKind): PortKind {
  return PORT_KIND_ALIASES[kind] ?? kind
}

export interface PortDef {
  name: string
  kind: PortKind
  /** Whether this input is required from upstream. Default: true.
   *  Required inputs that can't be satisfied show a warning and block execution.
   *  Optional inputs lock the local field when provided, fall back to local state when absent. */
  required?: boolean
  /** Hide this input from the block-card header source selector. The port still
   *  exists for data routing — auto-resolution picks the most recent matching
   *  upstream producer. Use for ports that are wired via an in-block control
   *  (toggle/dropdown) rather than the header. */
  hidden?: boolean
}

// ---- Block Component Interface ----

export interface BlockComponentProps {
  blockId: string
  /** Data from upstream blocks, keyed by port name */
  inputs: Record<string, unknown>
  /** Push output data for a port */
  setOutput: (portName: string, value: unknown) => void
  /** Optional control output from execute functions. */
  // Keep this minimal: blocks can request a graceful chain stop without erroring.
  registerExecute: (fn: (inputs: Record<string, unknown>, signal: AbortSignal) => Promise<void | BlockExecuteResult>) => void
  /** Register this block's execute function for the pipeline runner.
   *  The function receives resolved inputs at execution time (not stale closures). */
  /** Set a custom status badge label (e.g. "Generating prompt…", "Upscaling…").
   *  Shown while the block is running. Cleared automatically on status change. */
  setStatusMessage: (message: string | undefined) => void
  /** Optional: update the block execution status outside the main runner.
   *  Used for resumable polling when route navigation unmounts the pipeline UI. */
  setExecutionStatus?: (status: BlockStatus, error?: string) => void
  /** Hint which output port name is active (e.g. 'image' or 'video').
   *  Used to narrow the add-block menu for blocks with multiple output kinds.
   *  Call with empty string to clear the hint. */
  setOutputHint?: (activePortName: string) => void
  /** Inject custom action elements into the block card header (next to bypass/remove icons). */
  setHeaderActions?: (node: React.ReactNode) => void
  /** Non-blocking warnings shown as a warning badge in the block header, next to the
   *  status badge. Pass [] to clear. Errors that block a run stay in the block body. */
  setHeaderWarnings?: (warnings: BlockWarning[]) => void
  /** Media loaders: the number of items the fullest media section shows (null to clear).
   *  The card narrows to the md width while this is at most 2. Call it through
   *  `useMediaItemCount` (lib/pipeline/use-media-item-count.ts). */
  setMediaItemCount?: (count: number | null) => void
  /** Static graph lookup: does *any* upstream ancestor declare an output port
   *  of the given kind? True even if the upstream hasn't run yet — this is
   *  derived from wiring, not runtime data. Use for "an upstream WILL emit X"
   *  signaling before the pipeline runs. */
  hasUpstreamProducer?: (portKind: PortKind) => boolean
}

/** A non-blocking warning shown in the block header's warning badge. */
export interface BlockWarning {
  /** Stable id, so the badge can keep its state while messages update. */
  id: string
  message: string
  /** One optional fix, e.g. "Add Video Viewer". */
  action?: { label: string; onClick: () => void }
  /** One optional external link, opened in a new tab, e.g. "Report price change". */
  link?: { label: string; href: string }
}

export interface BlockExecuteResult {
  /** Gracefully terminate the current chain after this block. */
  terminateChain?: boolean
  /** Block had partial failures but produced usable outputs. */
  partialFailure?: boolean
}

export interface BlockForwardRule {
  fromInput: string
  toOutput: string
  when?: 'if_present' | 'always'
}

// ---- Node Type Definition ----

export type NodeSize = 'sm' | 'md' | 'lg' | 'huge'

export interface NodeTypeDef {
  type: string
  label: string
  description: string
  size: NodeSize
  /** The card starts at `size`'s width and grows with its content, up to a cap (block-card.tsx).
   *  For a block that lays media out in one row, such as a side-by-side viewer. */
  growWidth?: boolean
  /** What the block is for: image, video, loader (loaders and utilities) or prompt.
   *  Sets the block's colour on the card and its section in the add-block menu
   *  (see `lib/pipeline/block-role.ts`). Without it the role comes from the ports. */
  role?: BlockRole
  canStart: boolean
  inputs: PortDef[]
  outputs: PortDef[]
  /** Block types that typically feed THIS block. Surfaced as "Suggested" in the
   *  add-block picker when this block is the one being added — informational
   *  only, not auto-inserted. Use slugs from `BlockDef.type`. */
  suggestedUpstream?: string[]
  /** Block types that typically come AFTER this block. Surfaced as "Suggested"
   *  in the add-block picker when this block is the upstream. */
  suggestedDownstream?: string[]
}

/** One declared in-prompt context fact (see BlockDef.contextFacts). */
export interface ContextFact {
  /** The config-key suffix the value is stored under: `block_<id>_<key>`. */
  key: string
  /** Dotted path into the parsed session value (e.g. 'duration' inside a
   *  stored params object, or 'settings.clip.duration' deeper). */
  path?: string
  /** The value the block uses when nothing valid is stored; absent means the
   *  fact is unavailable until the user sets one. */
  default?: string | number
}

// ---- Block Definition (self-contained: metadata + component) ----

export interface BlockDef extends NodeTypeDef {
  component: ComponentType<BlockComponentProps>
  /** Explicit forwarding from input ports to output ports. */
  forwards?: BlockForwardRule[]
  /** localStorage keys to save/restore (without the `block_${id}_` prefix).
   *  Omit runtime-only keys like status or output. */
  configKeys?: string[]
  /** The `configKeys` this block writes itself while it runs (its own result,
   *  e.g. the Prompt Writer's text). A saved run keeps every other key as it
   *  was when the block started, and reads these when the run ends. */
  resultConfigKeys?: string[]
  /** Short usage notes, one per line. When set, the block card's header shows an
   *  info button that opens them (`components/pipeline/block-info-button.tsx`);
   *  a block never builds its own. Omit for blocks that need no explanation. */
  info?: string[]
  /** If true, this block is only visible when --advanced mode is enabled. */
  advanced?: boolean
  /** Block types inserted directly before this block whenever it is added (first block,
   *  mid-chain or in a branch), in the same action, in this order. A type is skipped
   *  when an enabled block directly upstream already has it, since that block is then
   *  the closest source. Used by generation blocks to spawn their loaders. */
  starterPrereqs?: string[]
  /** Block types this block stands in for as a starter prerequisite: when it is the
   *  enabled block directly upstream, those prerequisites are not inserted (the Load
   *  Character block in place of the loaders). */
  satisfiesPrereqs?: string[]
  /** When true, this block produces multiple items and the pipeline runner
   *  executes the entire downstream chain once per item, sequentially. */
  iterator?: boolean
  /** Which output port contains the array of items to iterate over.
   *  Defaults to the first output port name. */
  iteratorOutput?: string
  /** Where this block's in-prompt context facts live, for the Prompt Writer's
   *  downstream context section (opt-in). A block with no `contextFacts` is
   *  never a downstream-context consumer; ledger generation blocks and Remote
   *  ComfyUI blocks are read by their own adapters instead. */
  contextFacts?: Partial<Record<'duration' | 'aspect_ratio', ContextFact>>
}

// ---- Registries ----

export const NODE_TYPES: Record<string, NodeTypeDef> = {}

const BLOCK_DEFS: Record<string, BlockDef> = {}

const COMPONENT_MAP: Record<string, ComponentType<BlockComponentProps>> = {}

let _advancedMode = false
const _advancedListeners: Array<() => void> = []

/** Enable or disable advanced blocks at runtime. */
export function setAdvancedMode(enabled: boolean) {
  if (_advancedMode === enabled) return
  _advancedMode = enabled
  _advancedListeners.forEach((fn) => fn())
}

export function isAdvancedMode(): boolean {
  return _advancedMode
}

export function onAdvancedModeChange(fn: () => void): () => void {
  _advancedListeners.push(fn)
  return () => {
    const idx = _advancedListeners.indexOf(fn)
    if (idx >= 0) _advancedListeners.splice(idx, 1)
  }
}

function isBlockVisible(def: BlockDef | NodeTypeDef): boolean {
  const full = BLOCK_DEFS[(def as BlockDef).type ?? ''] ?? def
  return !('advanced' in full && full.advanced) || _advancedMode
}

/** Register a complete block definition (metadata + component). */
export function registerBlockDef(def: BlockDef) {
  const { component, ...nodeDef } = def
  NODE_TYPES[def.type] = nodeDef
  BLOCK_DEFS[def.type] = def
  COMPONENT_MAP[def.type] = component
}

export function getBlockDef(type: string): BlockDef | undefined {
  return BLOCK_DEFS[type]
}

export function listBlockDefs(): BlockDef[] {
  return Object.values(BLOCK_DEFS)
}

export function getBlockComponent(type: string): ComponentType<BlockComponentProps> | undefined {
  return COMPONENT_MAP[type]
}

// ---- Lookup Helpers ----

export function getNodeType(type: string): NodeTypeDef | undefined {
  return NODE_TYPES[type]
}

/** Return node types whose inputs can be satisfied by the given output kinds. */
export function getValidNextTypes(outputKinds: Set<PortKind>): NodeTypeDef[] {
  const canonicalOutputKinds = new Set([...outputKinds].map((kind) => canonicalizePortKind(kind)))
  return Object.values(NODE_TYPES).filter(
    (def) =>
      isBlockVisible(def) &&
      def.inputs.length > 0 &&
      def.inputs.some((inp) => canonicalOutputKinds.has(canonicalizePortKind(inp.kind))),
  )
}

/** Node types allowed as the first block in a pipeline. */
export function getStarterTypes(): NodeTypeDef[] {
  return Object.values(NODE_TYPES).filter((def) => def.canStart && isBlockVisible(def))
}
