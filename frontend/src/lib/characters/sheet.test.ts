import { describe, expect, it } from 'vitest'
import { getModeSpec } from '@/lib/byok/catalog'
import { CATALOG_BOTH, CATALOG_KIE, CATALOG_NONE } from '@/lib/byok/__fixtures__'
import { EMPTY_PARAMS } from '@/lib/byok/params'
import type { Character, CharacterMedia } from './types'
import {
  buildSheetRequest,
  chooseSheetReferences,
  sheetFileName,
  sheetModels,
  sheetParamsFor,
  sheetOf,
  sheetReferenceChoices,
  sheetRequestReferences,
  sheetRunLabel,
} from './sheet'

const id = (n: number) => `media_${String(n).padStart(32, '0')}`

function item(n: number, kind: CharacterMedia['kind'], label: string, extra: Partial<CharacterMedia> = {}): CharacterMedia {
  return {
    id: id(n),
    kind,
    label,
    description: '',
    local: `/outputs/characters/char_a/${id(n)}_${label}`,
    size_bytes: 1000 + n,
    width: kind === 'audio' ? null : 1024,
    height: kind === 'audio' ? null : 1024,
    duration_s: kind === 'audio' ? 3 : null,
    position: n,
    created_at: '2026-12-01T10:00:00Z',
    ...extra,
  }
}

const FACE = item(1, 'image', 'face.png')
const SIDE = item(2, 'image', 'side.png')
const SHEET = item(3, 'image', 'sheet.png')
const CLIP = item(4, 'video', 'walk.mp4')
const VOICE = item(5, 'audio', 'voice.mp3')

function mia(over: Partial<Character> = {}): Character {
  return {
    id: 'char_a',
    name: 'Mia',
    description: '',
    created_at: '',
    updated_at: '',
    default_face_id: FACE.id,
    default_audio_id: VOICE.id,
    sheet_id: null,
    media: [FACE, SIDE, SHEET, CLIP, VOICE],
    ...over,
  }
}

describe('the run a sheet job makes', () => {
  it('is named for the character it belongs to', () => {
    expect(sheetRunLabel('Mia')).toBe('Sheet · Mia')
    expect(sheetRunLabel('  Mia  ')).toBe('Sheet · Mia')
    expect(sheetRunLabel('')).toBe('Sheet · the character')
    // The backend takes at most 200 characters.
    expect(sheetRunLabel('x'.repeat(400)).length).toBe(200)
  })
})

describe('the sheet is one of the character images', () => {
  it('is the image the pointer names', () => {
    expect(sheetOf(mia())).toBeNull()
    expect(sheetOf(mia({ sheet_id: SHEET.id }))).toEqual(SHEET)
  })

  it('is nothing when that image is gone or is not an image', () => {
    expect(sheetOf(mia({ sheet_id: id(99) }))).toBeNull()
    expect(sheetOf(mia({ sheet_id: CLIP.id }))).toBeNull()
    expect(sheetOf(mia({ sheet_id: null }))).toBeNull()
  })

  it('lists only images as what a sheet can be built from', () => {
    expect(sheetReferenceChoices(mia()).map((m) => m.id)).toEqual([FACE.id, SIDE.id, SHEET.id])
    expect(sheetReferenceChoices(mia({ media: [CLIP, VOICE] }))).toEqual([])
  })

  it('names the finished sheet after the model that made it', () => {
    expect(sheetFileName('seedream-5.5')).toBe('sheet-seedream-5.5.png')
    expect(sheetFileName('../../etc/passwd')).toBe('sheet-etc-passwd.png')
    expect(sheetFileName('')).toBe('sheet.png')
    expect(sheetFileName('GPT Image 2.6')).not.toContain('/')
  })
})

describe('choosing the references', () => {
  const sheet = mia({ sheet_id: SHEET.id })

  it('sends images of this character, in its own order', () => {
    expect(chooseSheetReferences(sheet, [SHEET.id, FACE.id], 5).map((m) => m.id)).toEqual([FACE.id, SHEET.id])
  })

  it('drops repeats, other kinds and ids that are not here', () => {
    expect(chooseSheetReferences(sheet, [FACE.id, FACE.id], 5).map((m) => m.id)).toEqual([FACE.id])
    expect(chooseSheetReferences(sheet, [VOICE.id, CLIP.id, id(99)], 5)).toEqual([])
  })

  it('keeps the first ones in character order when more are chosen than the cap', () => {
    expect(chooseSheetReferences(sheet, [SHEET.id, SIDE.id, FACE.id], 2).map((m) => m.id)).toEqual([FACE.id, SIDE.id])
    expect(chooseSheetReferences(sheet, [FACE.id, SIDE.id], 0)).toEqual([])
  })
})

describe('the sheet settings a model can actually take', () => {
  it('uses the ledger default when there is no spec', () => {
    expect(sheetParamsFor(null)).toBe(EMPTY_PARAMS)
    expect(sheetParamsFor(undefined)).toBe(EMPTY_PARAMS)
  })

  it('asks for 3:4, 2K and PNG on a model that offers them', () => {
    const spec = getModeSpec(CATALOG_KIE, 'kie', 'seedream-5.5', 'image_to_image')
    expect(spec).not.toBeNull()
    expect(sheetParamsFor(spec)).toEqual({ duration: null, resolution: '2K', aspect_ratio: '3:4', settings: { output_format: 'png' } })
  })

  it('keeps the ledger default for what a model does not offer', () => {
    // GPT Image Economy has no resolution list and no 3:4.
    const spec = getModeSpec(CATALOG_KIE, 'kie', 'gpt-image-2.6', 'image_to_image')
    const economy = spec?.variants.find(([name]) => name === 'economy')?.[1] ?? null
    expect(sheetParamsFor(economy)).toEqual({ duration: null, resolution: null, aspect_ratio: null, settings: { output_format: 'png' } })
  })
})

describe('the models a sheet can be made with', () => {
  const ids = (provider: 'kie' | 'piapi', refCount: number) => sheetModels(CATALOG_BOTH, provider, refCount).map((m) => m.id)

  it('offers every image-to-image model the provider can serve', () => {
    expect(ids('kie', 1)).toEqual(['seedream-5-pro', 'seedream-5-flash', 'seedream-5.5', 'gpt-image-2.6', 'minimax-h3-image', 'nano-banana-3'])
    // PiAPI serves only Seedream 5 Pro and Lite as image-to-image, and Lite is not in the Kie-only fixture set.
    expect(ids('piapi', 1)).toEqual(['seedream-5-pro', 'seedream-5-lite'])
  })

  it('never offers the upscaler: it takes no prompt and one image', () => {
    expect(ids('kie', 1)).not.toContain('image-upscaler')
    expect(ids('piapi', 1)).not.toContain('image-upscaler')
  })

  it('drops a model that cannot take this many references', () => {
    const many = Array.from({ length: 12 }, (_, n) => item(n, 'image', `p${n}.png`))
    const character = mia({ media: many })
    const chosen = chooseSheetReferences(character, many.map((m) => m.id), 12)
    expect(chosen).toHaveLength(12)
    expect(ids('kie', 12)).toEqual(['gpt-image-2.6', 'minimax-h3-image', 'nano-banana-3'])
  })

  it('offers nothing without a provider or without a reference', () => {
    expect(sheetModels(CATALOG_BOTH, null, 1)).toEqual([])
    expect(sheetModels(CATALOG_BOTH, 'kie', 0)).toEqual([])
    expect(sheetModels(CATALOG_NONE, 'kie', 1)).toEqual([])
  })
})

describe('the request a sheet is made with', () => {
  it('sends the character files as local image references', () => {
    const refs = sheetRequestReferences([FACE, SHEET])
    expect(refs).toHaveLength(2)
    expect(refs[0]).toEqual({
      kind: 'image',
      role: 'reference',
      local: FACE.local,
      width: 1024,
      height: 1024,
      size_bytes: 1001,
    })
    expect(refs.every((r) => r.local?.startsWith('/outputs/characters/'))).toBe(true)
  })

  it('keeps the size of a reference the app never measured', () => {
    const blind = item(7, 'image', 'blind.png', { width: null, height: null })
    expect(sheetRequestReferences([blind])[0]).not.toHaveProperty('width')
    expect(sheetRequestReferences([blind])[0]).not.toHaveProperty('height')
    expect(sheetRequestReferences([blind])[0]).toMatchObject({ size_bytes: 1007 })
  })

  it('builds the body the validate, estimate and submit routes take', () => {
    const spec = getModeSpec(CATALOG_KIE, 'kie', 'seedream-5.5', 'image_to_image')
    const request = buildSheetRequest(
      { provider: 'kie', model: 'seedream-5.5', params: sheetParamsFor(spec), prompt: '  a neutral sheet  ', references: [FACE] },
      spec,
    )
    expect(request).toEqual({
      provider: 'kie',
      model: 'seedream-5.5',
      mode: 'image_to_image',
      params: { prompt: 'a neutral sheet', resolution: '2K', aspect_ratio: '3:4', settings: { output_format: 'png' } },
      references: [{ kind: 'image', role: 'reference', local: FACE.local, width: 1024, height: 1024, size_bytes: 1001 }],
    })
  })

  it('still sends the prompt when the model is unknown to the catalog', () => {
    const request = buildSheetRequest(
      { provider: 'kie', model: 'gone', params: EMPTY_PARAMS, prompt: 'a sheet', references: [] },
      null,
    )
    expect(request.params).toEqual({ settings: {}, prompt: 'a sheet' })
    expect(request.references).toEqual([])
  })
})
