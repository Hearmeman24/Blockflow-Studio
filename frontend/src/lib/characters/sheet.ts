/**
 * The character sheet, in pure functions.
 *
 * A sheet is one of the character's own images that the user marked as its
 * reference sheet (`character.sheet_id`): nothing here invents a kind, a model
 * or a size. The settings worth preferring for a sheet (`3:4`, `2K`, PNG, what
 * the HearmemanAI trainer asks Seedream for) are used only when the chosen
 * model's ledger spec offers them; everything else keeps the ledger default.
 * The prompt itself comes from the backend (`GET /api/characters/sheet/prompt`).
 */
import { getModeSpec, mediaLimit, modelAvailability, modelsForMode } from '@/lib/byok/catalog'
import { buildRequestParams, EMPTY_PARAMS, type ParamState } from '@/lib/byok/params'
import { toRequestReference } from '@/lib/byok/references'
import type {
  CatalogModel,
  GenerationMode,
  GenerationRequest,
  ModeSpec,
  ProviderCatalog,
  ProviderId,
  RequestReference,
} from '@/lib/byok/types'
import type { Character, CharacterMedia } from './types'

export const SHEET_MODE: GenerationMode = 'image_to_image'

/** What the trainer asks for a sheet; each is used only when the model offers it. */
export const SHEET_PREFERENCES = { aspect_ratio: '3:4', resolution: '2K', output_format: 'png' } as const

/** The backend publishes its own cap; this is what the modal assumes before it answers. */
export const SHEET_REFERENCE_CAP = 5

/** The image marked as the sheet, or null. An image that is no longer there is no sheet. */
export function sheetOf(character: Character): CharacterMedia | null {
  if (!character.sheet_id) return null
  return character.media.find((m) => m.id === character.sheet_id && m.kind === 'image') ?? null
}

/** The character's images, in its own order: what a sheet can be built from. */
export function sheetReferenceChoices(character: Character): CharacterMedia[] {
  return character.media.filter((m) => m.kind === 'image')
}

/**
 * The chosen ids as references to send: images of this character only, no
 * duplicates, in the character's order, never more than `cap` (the first ones
 * in that order are kept).
 */
export function chooseSheetReferences(character: Character, ids: readonly string[], cap: number): CharacterMedia[] {
  const chosen = new Set(ids)
  return sheetReferenceChoices(character).filter((m) => chosen.has(m.id)).slice(0, Math.max(0, cap))
}

/** The settings for a sheet on this model: the preferred values it offers, else its defaults. */
export function sheetParamsFor(spec: ModeSpec | null | undefined): ParamState {
  if (!spec) return EMPTY_PARAMS
  const format = spec.settings.find((s) => s.key === 'output_format' && s.type === 'enum')
  const settings: Record<string, string | number | boolean> = format?.choices.includes(SHEET_PREFERENCES.output_format)
    ? { output_format: SHEET_PREFERENCES.output_format }
    : {}
  return {
    duration: null,
    resolution: spec.resolutions?.values.includes(SHEET_PREFERENCES.resolution) ? SHEET_PREFERENCES.resolution : null,
    aspect_ratio: spec.aspect_ratios?.values.includes(SHEET_PREFERENCES.aspect_ratio) ? SHEET_PREFERENCES.aspect_ratio : null,
    settings,
  }
}

/**
 * The models the sheet modal offers on this provider: image-to-image models it
 * can actually run with `refCount` images and a prompt. An upscaler takes one
 * image and no prompt, so it is not a way to make a sheet.
 */
export function sheetModels(catalog: ProviderCatalog, provider: ProviderId | null, refCount: number): CatalogModel[] {
  if (!provider || refCount < 1) return []
  return modelsForMode(catalog, SHEET_MODE).filter((model) => {
    if (!modelAvailability(catalog, model.id, provider, SHEET_MODE).available) return false
    const spec = getModeSpec(catalog, provider, model.id, SHEET_MODE)
    if (!spec || spec.prompt.requirement === 'none') return false
    const limit = mediaLimit(spec, 'image')
    return limit !== null && limit.max_count >= refCount
  })
}

/** A sheet is built from the character's own files, so every reference is local. */
export function sheetRequestReferences(items: readonly CharacterMedia[]): RequestReference[] {
  return items.map((item) =>
    toRequestReference(
      {
        id: item.id,
        kind: 'image',
        role: 'reference',
        local: item.local,
        label: item.label,
        ...(item.width != null ? { width: item.width } : {}),
        ...(item.height != null ? { height: item.height } : {}),
        ...(item.size_bytes != null ? { size_bytes: item.size_bytes } : {}),
      },
      'reference',
    ),
  )
}

export interface SheetSelection {
  provider: ProviderId
  model: string
  params: ParamState
  prompt: string
  references: CharacterMedia[]
}

/** The validate/estimate/submit body for a sheet: what the modal chose, in the request's shape. */
export function buildSheetRequest(selection: SheetSelection, spec: ModeSpec | null | undefined): GenerationRequest {
  return {
    provider: selection.provider,
    model: selection.model,
    mode: SHEET_MODE,
    // The prompt is typed by hand; the provider gets it without the padding.
    params: spec
      ? buildRequestParams(spec, selection.params, selection.prompt.trim())
      : { settings: {}, prompt: selection.prompt.trim() },
    references: sheetRequestReferences(selection.references),
  }
}

/** The file name a finished sheet is stored under; the backend adds its own media id. */
/** The name of the Artifacts run a sheet job makes (backend/mcp_runs.py keeps it under 200). */
export function sheetRunLabel(characterName: string): string {
  const name = characterName.trim() || 'the character'
  return `Sheet · ${name}`.slice(0, 200)
}

export function sheetFileName(model: string): string {
  const who = model.replace(/[^a-z0-9.-]+/gi, '-').replace(/^[-.]+|[-.]+$/g, '')
  return who ? `sheet-${who}.png` : 'sheet.png'
}
