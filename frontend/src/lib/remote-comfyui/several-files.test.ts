/** A workflow that takes several files per input: its request, what stops a run, its badges and its record. */
import { describe, expect, it } from 'vitest'
import { jobSnapshot } from '@/test-utils/byok-harness'
import { R2V, T2V } from '@/test-utils/remote-comfyui-harness'
import { inputBadges } from './input-badges'
import { buildRunCheck, buildRunRequest, recordOfJob, runBlockers, type BlockerState } from './run'
import type { RemoteWorkflow } from './types'

const image = (n: number) => ({ kind: 'image-ref', local: `/outputs/${n}.png` })
const VIDEO = { kind: 'video-ref', local: '/outputs/a.mp4' }
const AUDIO = { kind: 'audio-ref', local: '/outputs/a.mp3' }
const draft = (workflow: RemoteWorkflow) => ({ workflow, pod: 'pod-a', drafts: {}, loras: [] })
const build = (workflow: RemoteWorkflow, inputs: Record<string, unknown>) => (
  buildRunRequest({ ...draft(workflow), prompt: 'x', inputs }).inputs
)

describe('the request', () => {
  it('sends a list for each kind that arrived, in order', () => {
    expect(build(R2V, { image: [image(2), image(1)], audio: AUDIO })).toEqual({
      prompt: 'x', images: ['/outputs/2.png', '/outputs/1.png'], audio: ['/outputs/a.mp3'],
    })
  })

  it('refuses more files than an input takes', () => {
    expect(() => build(R2V, { video: [VIDEO, VIDEO, VIDEO, VIDEO] })).toThrow('This workflow takes at most 3 videos, and 4 arrived.')
  })

  it('leaves out files the workflow does not take, also in the check', () => {
    expect(build(T2V, { image: [image(1)], video: VIDEO, audio: AUDIO })).toEqual({ prompt: 'x' })
    const check = (workflow: RemoteWorkflow) => buildRunCheck({ ...draft(workflow), prompt: 'x', hasSource: () => true })
    expect(check(T2V)).toMatchObject({ inputs: { prompt: 'x' }, pending_inputs: [] })
    expect(check(R2V)).toMatchObject({ inputs: { prompt: 'x' }, pending_inputs: ['images', 'videos', 'audio'] })
  })
})

describe('what stops a run', () => {
  const blockers = (workflow: RemoteWorkflow, over: Partial<BlockerState>) => runBlockers({
    list: { kind: 'ready', data: { pod: 'pod-a', workflows: [workflow], skipped: [], incomplete: false } },
    refresh: { kind: 'idle' },
    workflowId: workflow.id,
    readiness: {
      kind: 'ready',
      data: {
        workflow_id: workflow.id, pod: 'pod-a', digest: workflow.digest, status: 'ready', missing: [], message: null,
        loras: null, loras_truncated: false,
      },
    },
    drafts: {}, loraProblems: [], hasPrompt: true, hasSource: () => false, loaded: () => 0, link: 'none',
    ...over,
  })

  it('needs one source of any kind it takes', () => {
    expect(blockers(R2V, {})).toEqual(['needs at least one image, video or audio from a block before it'])
    expect(blockers(R2V, { hasSource: (kind) => kind === 'audio' })).toEqual([])
    expect(blockers(R2V, { hasSource: () => true, loaded: () => 4 })).toEqual([
      'takes at most 3 videos, and 4 are coming in', 'takes at most 3 audio files, and 4 are coming in',
    ])
  })

  it('never looks at files the workflow does not take', () => {
    expect(blockers(T2V, { hasSource: () => true, loaded: () => 4 })).toEqual([])
  })
})

describe('the badges', () => {
  const badges = (workflow: RemoteWorkflow, inputs: Record<string, unknown>) => (
    inputBadges(workflow, inputs, () => true).map((b) => [b.label, b.text])
  )

  it('are numbered by kind, each with its own mention; a source that has not run has no number', () => {
    expect(badges(R2V, { image: [image(1), image(2)], audio: AUDIO })).toEqual([
      ['Image 1', '<Picture 1>'], ['Image 2', '<Picture 2>'], ['Videos', ''], ['Audio 1', '<Audio 1>'],
    ])
    expect(badges(R2V, {})).toEqual([['Images', ''], ['Videos', ''], ['Audio', '']])
    expect(badges(T2V, { image: image(1) })).toEqual([])
  })

  it('an input of one file has its number and mention before its source has run', () => {
    const one = { ...R2V, inputs: [{ name: 'first', kind: 'image' as const, min: 1, max: 1, mention: '<Picture {n}>' }] }
    expect(badges(one, {})).toEqual([['Image 1', '<Picture 1>']])
  })
})

it('the record of a job has its prompt, not its lists of files', () => {
  const job = jobSnapshot({ request: { inputs: { images: ['/outputs/1.png'], prompt: 'A fox', audio: ['/outputs/a.mp3'] } } })
  expect(recordOfJob(job).prompt).toBe('A fox')
})
