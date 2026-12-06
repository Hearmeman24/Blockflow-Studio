import { describe, expect, it } from 'vitest'
import { readSent, sentSummary, withSent, type StoredSent } from './sent-details'

const RAW = {
  model: 'Seedance 2', prompt: 'A lighthouse at dusk',
  settings: [{ label: 'Resolution', value: '1080p' }, { label: 'Duration', value: '10 s' }, { label: 'Seed', value: '42' }],
  loras: [{ name: 'summervibes', strength: 0.8 }],
  references: [
    { kind: 'image', local: '/outputs/a.png', url: 'https://h/a.png' },
    { kind: 'video', url: 'https://h/clip.mp4?sig=1' },
    { kind: 'audio', local: '/outputs/voice.mp3' },
  ],
}

describe('readSent', () => {
  it('reads the stored record, preferring the local copy and naming each file', () => {
    expect(readSent(RAW)).toEqual({
      ...RAW,
      references: [
        { kind: 'image', url: '/outputs/a.png', label: 'a.png' },
        { kind: 'video', url: 'https://h/clip.mp4?sig=1', label: 'clip.mp4' },
        { kind: 'audio', url: '/outputs/voice.mp3', label: 'voice.mp3' },
      ],
    })
  })

  it('is null for anything that is not a record, and drops malformed entries', () => {
    for (const v of [null, undefined, 'x', 1, [], { prompt: 'p' }]) expect(readSent(v)).toBeNull()
    expect(readSent({
      model: 'M', prompt: 7, settings: [{ label: 'A' }, 'x', { label: 'B', value: 'b' }],
      loras: [{ strength: 1 }, { name: 'l', strength: 'x' }], references: [{ kind: 'text', local: '/x' }, { kind: 'image' }],
    })).toEqual({ model: 'M', prompt: '', settings: [{ label: 'B', value: 'b' }], loras: [{ name: 'l', strength: null }], references: [] })
  })
})

describe('readSent test', () => {
  it('reads a test label and description, and drops one missing either', () => {
    const test = { label: 'LoRA test', description: 'hmgirl at 0.5, 1, plus a clip without it · seed 7' }
    expect(readSent({ ...RAW, test })?.test).toEqual(test)
    expect(readSent({ ...RAW, test: { label: 'LoRA test' } })?.test).toBeUndefined()
    expect(readSent(RAW)?.test).toBeUndefined()
  })
})

describe('sentSummary', () => {
  it('is the settings that matter at a glance, then the LoRA count', () => {
    expect(sentSummary(readSent(RAW)!)).toBe('1080p · 10 s · Seed 42 · 1 LoRA')
    expect(sentSummary(readSent({ ...RAW, settings: [], loras: [{ name: 'a', strength: 1 }, { name: 'b', strength: 1 }] })!)).toBe('2 LoRAs')
    expect(sentSummary(readSent({ ...RAW, settings: [{ label: 'Quality', value: 'high' }], loras: [] })!)).toBe('')
  })
})

describe('withSent', () => {
  it('puts the record on every media ref, keeping each ref\'s own meta', () => {
    const sent = RAW as StoredSent
    const result = {
      state: 'completed', audio: '/outputs/a.m4a',
      video: { kind: 'video-ref', local: '/outputs/v.mp4', meta: { job_id: 'j' } },
      images: [{ kind: 'image-ref', local: '/outputs/1.png' }],
    }
    expect(withSent(result, sent)).toEqual({
      state: 'completed', audio: '/outputs/a.m4a',
      video: { kind: 'video-ref', local: '/outputs/v.mp4', meta: { job_id: 'j', sent } },
      images: [{ kind: 'image-ref', local: '/outputs/1.png', meta: { sent } }],
    })
  })
})
