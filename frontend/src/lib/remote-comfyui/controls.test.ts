import { describe, expect, it } from 'vitest'
import { randomSeed, readControl, toDraft, workflowSettings, type ControlDraft } from './controls'
import type { IntegerControl, SeedControl, SelectControl } from './types'

const ratio: SelectControl = { name: 'aspect_ratio', type: 'select', label: 'Aspect ratio', options: ['1:1', '9:16'], default: '9:16' }
const duration: IntegerControl = { name: 'duration', type: 'integer', label: 'Duration', unit: 's', min: 1, max: 15, default: 5 }
const seed: SeedControl = { name: 'seed', type: 'seed', label: 'Seed', min: 0, max: Number.MAX_SAFE_INTEGER }

describe('readControl', () => {
  it('uses the workflow default until the user chooses, and a random seed', () => {
    expect(readControl(ratio, undefined)).toEqual({ ok: true, value: '9:16' })
    expect(readControl(duration, undefined)).toEqual({ ok: true, value: 5 })
    expect(readControl(seed, undefined)).toEqual({ ok: true, value: null })
    expect(readControl(seed, null)).toEqual({ ok: true, value: null })
  })

  it.each([1, 15])('accepts a duration of %s', (value) => {
    expect(readControl(duration, value)).toEqual({ ok: true, value })
  })

  it.each([0, 16, -1, 1.5, '', '5', '1.5', 'abc', true, null, NaN])('refuses a duration of %s and never clamps it', (value) => {
    expect(readControl(duration, value as ControlDraft)).toEqual({
      ok: false, message: 'Duration must be a whole number from 1 to 15.',
    })
  })

  it.each([0, 2 ** 53 - 1])('accepts a seed of %s', (value) => {
    expect(readControl(seed, value)).toEqual({ ok: true, value })
  })

  it.each([-1, 2 ** 53, '9007199254740992', '9007199254740993', ''])('refuses a seed of %s', (value) => {
    expect(readControl(seed, value).ok).toBe(false)
  })

  it.each(['16:9', '', 1, null])('refuses the option %s and never picks another', (value) => {
    expect(readControl(ratio, value as ControlDraft).ok).toBe(false)
  })
})

describe('toDraft', () => {
  it('stores a plain whole number as a number and keeps anything else as typed', () => {
    expect(toDraft('5')).toBe(5)
    expect(toDraft('0')).toBe(0)
    expect(toDraft('-1')).toBe(-1)
    expect(toDraft('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER)
    for (const text of ['', '1.5', '05', '-0', '1e1', ' 5', '9007199254740992']) expect(toDraft(text)).toBe(text)
  })
})

describe('randomSeed', () => {
  it('always stays inside the limits', () => {
    expect(randomSeed(seed, () => 0)).toBe(0)
    const top = randomSeed(seed, () => 1 - 2 ** -53)
    expect(readControl(seed, top)).toEqual({ ok: true, value: top })
    expect(randomSeed({ ...seed, min: 7, max: 7 }, () => 0.9)).toBe(7)
  })
})

describe('workflowSettings', () => {
  it('reads only own, well-formed entries of one workflow', () => {
    expect(workflowSettings({ a: { duration: 9 }, b: { duration: 2 } }, 'a')).toEqual({ duration: 9 })
    expect(workflowSettings({ a: {} }, 'constructor')).toEqual({})
    for (const odd of [null, 'x', [], { a: null }, { a: 'x' }, { a: [] }]) expect(workflowSettings(odd, 'a')).toEqual({})
  })
})
