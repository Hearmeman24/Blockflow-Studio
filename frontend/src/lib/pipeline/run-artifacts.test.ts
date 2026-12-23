import { describe, expect, it } from 'vitest'
import { findPrimaryArtifact, runOutputs } from '@/lib/artifacts/run-media'
import type { BlockResult, RunEntry } from '@/lib/types'
import { splitRunResults } from './run-artifacts'

const gen = (kind: string, job: string) => ({ kind: `${kind}-ref`, local: `/outputs/${job}`, meta: { job_id: job, provider: 'kie', model: 'm', cost: null } })
const plain = (kind: string, name: string) => ({ kind: `${kind}-ref`, local: `/outputs/${name}` })

function results(...blocks: Record<string, unknown>[]): BlockResult[] {
  return blocks.map((outputs, i) => ({
    block_index: i, block_type: `t${i}`, block_label: `B${i}`, status: 'completed',
    outputs: Object.fromEntries(Object.entries(outputs).map(([kind, value]) => [kind, { kind, value }])),
  }))
}
const all = () => true
const shown = (r: BlockResult[]) => runOutputs({ block_results: r, flow_snapshot: {} } as unknown as RunEntry).map((o) => o.url)
const split = (r: BlockResult[], finished: (i: number) => boolean = all) => splitRunResults(r, finished).map((a) => [a.producer, shown(a.results)])

describe('splitRunResults', () => {
  it('gives an image and the video made from it one artifact each', () => {
    const image = gen('image', 'a.png')
    const video = gen('video', 'b.mp4')
    const run = results({ image }, { image }, { video }, { video })
    expect(split(run)).toEqual([[0, ['/outputs/a.png']], [2, ['/outputs/b.mp4']]])
    // Every block stays, so indexes still match the saved flow.
    for (const a of splitRunResults(run, all)) expect(a.results.map((b) => b.block_index)).toEqual([0, 1, 2, 3])
  })

  it('leaves a run with one generation, or none, whole', () => {
    const one = results({ image: plain('image', 'in.png') }, { video: gen('video', 'b.mp4') }, { video: plain('video', 'fx.mp4') })
    expect(splitRunResults(one, all)).toEqual([{ producer: null, results: one }])
    const none = results({ text: 'hi' })
    expect(splitRunResults(none, all)).toEqual([{ producer: null, results: none }])
  })

  it('keeps every output of one block together', () => {
    const images = [gen('image', 'a.png'), gen('image', 'b.png')]
    expect(split(results({ image: images }, { video: gen('video', 'c.mp4') }))).toEqual([
      [0, ['/outputs/a.png', '/outputs/b.png']], [1, ['/outputs/c.mp4']],
    ])
  })

  it('shows only its own images when a viewer received those of two blocks', () => {
    const a = gen('image', 'a.png')
    const b = gen('image', 'b.png')
    expect(split(results({ image: a }, { image: b }, { image: [a, b] }))).toEqual([[0, ['/outputs/a.png']], [1, ['/outputs/b.png']]])
  })

  it('leaves out a generation carried over by Continue', () => {
    const run = results({ video: gen('video', 'old.mp4') }, { image: gen('image', 'new.png') })
    expect(split(run, (i) => i === 1)).toEqual([[1, ['/outputs/new.png']]])
  })

  it('stays whole when nothing was generated in this run', () => {
    const run = results({ image: gen('image', 'a.png') }, { video: gen('video', 'b.mp4') }, { text: 'x' })
    expect(splitRunResults(run, (i) => i === 2)).toEqual([{ producer: null, results: run }])
  })

  it('never shows a loaded video in place of a generated image, and keeps loaded references', () => {
    const face = plain('image', 'characters/face.png')
    const run = results({ image: face, video: plain('video', 'in.mp4') }, { image: gen('image', 'a.png') }, { video: plain('video', 'ref.mp4') }, { video: gen('video', 'b.mp4') })
    expect(split(run)).toEqual([[1, ['/outputs/a.png']], [3, ['/outputs/b.mp4']]])
    for (const a of splitRunResults(run, all)) expect(a.results[0].outputs.image.value).toEqual(face)
  })

  it('keeps an edit made after the last generation, and all text and metadata', () => {
    const fx = plain('video', 'fx.mp4')
    const run = results({ text: 'p' }, { image: gen('image', 'a.png') }, { video: gen('video', 'b.mp4'), metadata: { job_id: 'b.mp4' } }, { video: fx })
    const [image, video] = splitRunResults(run, all)
    expect(video.results[3].outputs.video.value).toEqual(fx)
    expect(findPrimaryArtifact(video.results)?.blockIndex).toBe(2)
    expect(image.results[3].outputs).toEqual({})
    for (const a of [image, video]) {
      expect(a.results[0].outputs.text.value).toBe('p')
      expect(a.results[2].outputs.metadata.value).toEqual({ job_id: 'b.mp4' })
    }
  })
})
