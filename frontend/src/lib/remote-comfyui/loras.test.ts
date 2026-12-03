import { describe, expect, it } from 'vitest'
import {
  loraErrors,
  loraRequest,
  readStrength,
  restoreLoras,
  searchLoras,
  splitName,
  stepStrength,
  toStrengthDraft,
  type KnownLoras,
  type LoraRow,
} from './loras'
import type { RemoteLoras } from './types'

const LIMITS: RemoteLoras = { max: 2, min: -2, max_strength: 2, step: 0.05, default: 1 }
const KNOWN: KnownLoras = { names: ['a.safetensors', 'dir/b.safetensors'], truncated: false }
const row = (name: string, strength: LoraRow['strength'] = 1, id = name): LoraRow => ({ id, name, strength })

describe('strength', () => {
  it.each<[string, number | string]>([
    ['1', 1], ['0.5', 0.5], ['-2', -2], ['0', 0],
    ['', ''], ['-', '-'], ['.', '.'], ['1.', '1.'], ['0.50', '0.50'], ['1e1', '1e1'], ['abc', 'abc'], [' 1', ' 1'], ['-0', '-0'],
  ])('keeps "%s" as typed', (text, draft) => {
    expect(toStrengthDraft(text)).toBe(draft)
    expect(String(toStrengthDraft(text))).toBe(text)
  })

  it.each<[number | string, number]>([[1, 1], [-2, -2], [2, 2], [0.123, 0.123], ['0.50', 0.5], ['1.', 1], ['.5', 0.5], ['-.5', -0.5]])(
    'reads %s', (draft, value) => expect(readStrength(LIMITS, draft)).toEqual({ ok: true, value }),
  )

  it.each<number | string>(['', '-', '.', '-.', 'abc', '1e1', ' 1', '1,5', 'Infinity', '0x1', -2.01, 2.01, '99', NaN, Infinity])(
    'refuses %s and never clamps it', (draft) => {
      expect(readStrength(LIMITS, draft)).toEqual({ ok: false, message: 'Strength must be a number from -2 to 2.' })
    },
  )

  it('steps without rounding noise and stops at the limits', () => {
    expect(stepStrength(LIMITS, 0.1, 1)).toBe(0.15)
    expect(stepStrength(LIMITS, 0.3, -1)).toBe(0.25)
    expect(stepStrength(LIMITS, 1.98, 1)).toBe(2)
    expect(stepStrength(LIMITS, 2, 1)).toBe(2)
    expect(stepStrength(LIMITS, -2, -1)).toBe(-2)
    expect(stepStrength(LIMITS, '-', 1)).toBe('-') // nothing to step from
    expect(stepStrength(LIMITS, 5, -1)).toBe(5) // an invalid value is not corrected
  })
})

describe('loraErrors', () => {
  const none = { name: null, strength: null }

  it('accepts distinct names that the pod has', () => {
    expect(loraErrors([row('a.safetensors'), row('dir/b.safetensors', -2)], LIMITS, KNOWN)).toEqual({ rows: [none, none], list: null })
  })

  it('calls a name unavailable only when the whole list is known', () => {
    const gone = [row('gone.safetensors')]
    expect(loraErrors(gone, LIMITS, KNOWN).rows[0].name).toMatch(/not on the pod/)
    expect(loraErrors(gone, LIMITS, null).rows[0]).toEqual(none)
    expect(loraErrors(gone, LIMITS, { ...KNOWN, truncated: true }).rows[0]).toEqual(none)
    // Exactly: not another case, without the extension, or only the file name.
    for (const name of ['A.safetensors', 'a', 'b.safetensors', 'dir\\b.safetensors']) {
      expect(loraErrors([row(name)], LIMITS, KNOWN).rows[0].name).toMatch(/not on the pod/)
    }
  })

  it('marks the second use of a name, an invalid strength and too many rows', () => {
    const { rows, list } = loraErrors(
      [row('a.safetensors', 1, '1'), row('a.safetensors', '-', '2'), row('dir/b.safetensors', 1, '3')], LIMITS, KNOWN,
    )
    expect(rows[0]).toEqual(none)
    expect(rows[1]).toEqual({ name: expect.stringMatching(/already/), strength: expect.stringMatching(/Strength must be/) })
    expect(list).toMatch(/at most 2 LoRAs/)
  })
})

describe('requests and saved rows', () => {
  it('sends exact names and plain numbers in the order shown', () => {
    expect(loraRequest([row('dir/b.safetensors', '0.50'), row('a.safetensors', -1)], LIMITS))
      .toEqual([{ name: 'dir/b.safetensors', strength: 0.5 }, { name: 'a.safetensors', strength: -1 }])
    expect(() => loraRequest([row('a.safetensors', '-')], LIMITS)).toThrow(/Strength must be/)
  })

  it('reads saved rows back, keeping any name and draft, each with its own id', () => {
    const restored = restoreLoras({ i2v: [{ name: 'gone', strength: '-' }, { name: 'gone', strength: 1 }], constructor: [] })
    expect(restored.i2v.map(({ name, strength }) => ({ name, strength }))).toEqual([
      { name: 'gone', strength: '-' }, { name: 'gone', strength: 1 },
    ])
    expect(new Set(restored.i2v.map((r) => r.id)).size).toBe(2)
    expect(restoreLoras({ i2v: [{ name: 'x' }, { name: 5 }, null] }).i2v).toMatchObject([{ name: 'x', strength: '' }])
    for (const odd of [null, 'x', [], { i2v: 'x' }]) expect(restoreLoras(odd).i2v ?? []).toEqual([])
  })
})

describe('names', () => {
  it('keeps the end of a name apart, so names that differ there can be told apart', () => {
    const a = splitName('characters/minimax_h3/very_long_character_name_epoch_0010.safetensors')
    const b = splitName('characters/minimax_h3/very_long_character_name_epoch_0020.safetensors')
    expect(a.start).toBe(b.start)
    expect([a.end, b.end]).toEqual([expect.stringContaining('0010.safetensors'), expect.stringContaining('0020.safetensors')])
    expect(a.start + a.end).toBe('characters/minimax_h3/very_long_character_name_epoch_0010.safetensors')
    expect(splitName('short.pt')).toEqual({ start: '', end: 'short.pt' })
    expect(splitName('👩‍🎤'.repeat(30)).end).not.toMatch(/^[\uDC00-\uDFFF]/) // never half a character
  })

  it('finds every word anywhere in the name, in any order and case', () => {
    const names = ['chars/Alice_v1.safetensors', 'chars/alice_v2.safetensors', 'styles/Film.safetensors']
    expect(searchLoras(names, 'V2 alice')).toEqual([names[1]])
    expect(searchLoras(names, ' chars ')).toEqual([names[0], names[1]])
    expect(searchLoras(names, '')).toEqual(names)
    expect(searchLoras(names, 'zzz')).toEqual([])
  })
})
