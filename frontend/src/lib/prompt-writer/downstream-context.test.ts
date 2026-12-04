/**
 * The Prompt Writer's downstream-context resolver: the two facts (duration,
 * aspect ratio) a downstream generation block or Remote ComfyUI run would use,
 * from the ledger catalog or from the pod's workflow list. Pure functions;
 * the hook that finds the consumers is `use-downstream-context.ts`.
 */
import { describe, expect, it } from 'vitest'
import { CATALOG_BOTH, CATALOG_KIE } from '@/lib/byok/__fixtures__'
import type { ProviderCatalog } from '@/lib/byok/types'
import type { RemoteControl, RemoteWorkflow } from '@/lib/remote-comfyui/types'
import type { ContextFact } from '@/lib/pipeline/registry'
import {
  CONTEXT_KNOBS,
  DEFAULT_DOWNSTREAM_CONTEXT,
  REMOTE_UNREADABLE_REASON,
  computeDeclaredFacts,
  computeLedgerFacts,
  computeRemoteFacts,
  contextPreamble,
  contextSignature,
  knobDisplay,
  knobSubstitution,
  normalizeDownstreamContext,
  substituteContextTokens,
} from './downstream-context'

const t2v = { blockId: 'b1', type: 'textToVideo', label: 'Text to Video' }
const t2i = { blockId: 'b2', type: 'textToImage', label: 'Text to Image' }

describe('computeLedgerFacts', () => {
  it('reads the stored duration and aspect ratio of a video model, defaulting what is unset', () => {
    const facts = computeLedgerFacts(CATALOG_BOTH, t2v, { provider: 'kie', model: 'seedance-2', params: null })
    expect(facts.family).toBe('generation')
    expect(facts.summary).toContain('Seedance 2')
    expect(facts.knobs.duration).toMatchObject({ available: true, value: 5, reason: null })
    expect(facts.knobs.aspect_ratio).toMatchObject({ available: true, value: '16:9', reason: null })
  })

  it('uses the stored values when the block chose them', () => {
    const facts = computeLedgerFacts(CATALOG_BOTH, t2v, {
      provider: 'kie',
      model: 'seedance-2',
      params: { duration: 10, resolution: null, aspect_ratio: '4:3', settings: {} },
    })
    expect(facts.knobs.duration.value).toBe(10)
    expect(facts.knobs.aspect_ratio.value).toBe('4:3')
  })

  it('marks the auto duration as auto', () => {
    const facts = computeLedgerFacts(CATALOG_BOTH, t2v, {
      provider: 'kie',
      model: 'seedance-2',
      params: { duration: -1, resolution: null, aspect_ratio: null, settings: {} },
    })
    expect(facts.knobs.duration).toMatchObject({ available: true, value: -1, auto: true })
  })

  it('an image model has no duration control, but keeps its aspect ratio', () => {
    const facts = computeLedgerFacts(CATALOG_BOTH, t2i, { provider: 'kie', model: 'seedream-5-pro', params: null })
    expect(facts.knobs.duration).toMatchObject({ available: false, value: null })
    expect(facts.knobs.duration.reason).toBe('Seedream 5 Pro has no duration control.')
    expect(facts.knobs.aspect_ratio).toMatchObject({ available: true, value: '1:1' })
  })

  it('a model with neither control says so per knob', () => {
    const facts = computeLedgerFacts(CATALOG_BOTH, { blockId: 'b3', type: 'imageToImage', label: 'Image to Image' }, {
      provider: 'kie', model: 'image-upscaler', params: null,
    })
    expect(facts.knobs.duration.reason).toBe('Image Upscaler has no duration control.')
    expect(facts.knobs.aspect_ratio.reason).toBe('Image Upscaler has no aspect ratio control.')
  })

  it('with no model the knobs are unavailable and say the block has no model selected', () => {
    const empty: ProviderCatalog = {
      providers: { kie: { id: 'kie', name: 'Kie', configured: true } },
      modes: [{ id: 'text_to_video', name: 'Text to Video' }],
      media_kinds: ['video'],
      models: [],
      unsupported_features: [],
      unverified: [],
    }
    const facts = computeLedgerFacts(empty, t2v, { provider: null, model: null, params: null })
    expect(facts.summary).toBeNull()
    expect(facts.knobs.duration).toMatchObject({ available: false, value: null })
    expect(facts.knobs.duration.reason).toBe('Text to Video has no model selected.')
    expect(facts.knobs.aspect_ratio.reason).toBe('Text to Video has no model selected.')
  })

  it('garbage saved params fall back to the ledger defaults', () => {
    const facts = computeLedgerFacts(CATALOG_KIE, t2v, {
      provider: 'kie', model: 'kling-4.0', params: { duration: 'ten', settings: null } as never,
    })
    expect(facts.knobs.duration).toMatchObject({ available: true, value: 5 })
    expect(facts.knobs.aspect_ratio).toMatchObject({ available: true, value: '16:9' })
  })
})

describe('computeRemoteFacts', () => {
  const rc = { blockId: 'r1', type: 'remoteComfyui', label: 'Remote ComfyUI' }
  const integer = (over: Partial<Extract<RemoteControl, { type: 'integer' }>> = {}): RemoteControl => ({
    name: 'num_frames', type: 'integer', label: 'Frames', unit: 's', min: 1, max: 120, default: 24, ...over,
  })
  const select = (over: Partial<Extract<RemoteControl, { type: 'select' }>> = {}): RemoteControl => ({
    name: 'size', type: 'select', label: 'Size', options: ['16:9', '4:3', '1:1'], default: '16:9', ...over,
  })
  const workflow = (controls: RemoteControl[], over: Partial<RemoteWorkflow> = {}): RemoteWorkflow => ({
    id: 'wf1', version: 1, title: 'My Wan workflow', inputs: [], controls, min_files: 0,
    output_kind: 'video', loras: null, digest: 'd1', ...over,
  })

  it('maps an integer control in seconds to duration and a ratio option to aspect ratio', () => {
    const facts = computeRemoteFacts(rc, { workflowId: 'wf1', settings: {} }, [workflow([integer(), select()])])
    expect(facts.family).toBe('remoteComfyui')
    expect(facts.summary).toBe('My Wan workflow')
    expect(facts.knobs.duration).toMatchObject({ available: true, value: 24, reason: null })
    expect(facts.knobs.aspect_ratio).toMatchObject({ available: true, value: '16:9', reason: null })
  })

  it('matches duration and aspect by name or label first', () => {
    const facts = computeRemoteFacts(rc, { workflowId: 'wf1', settings: {} }, [
      workflow([
        integer({ name: 'frames', label: 'Duration (s)', unit: null }),
        select({ name: 'out', label: 'My aspect', options: ['wide', '16:9'] }),
      ]),
    ])
    expect(facts.knobs.duration.value).toBe(24)
    expect(facts.knobs.aspect_ratio.value).toBe('16:9')
  })

  it('falls back to the structural matches: a ratio option for aspect, a seconds unit for duration', () => {
    const facts = computeRemoteFacts(rc, { workflowId: 'wf1', settings: {} }, [
      workflow([select({ name: 'ratio', label: 'Ratio', options: ['16:9'] }), integer({ name: 'clip_len', label: 'Length', unit: 's' })]),
    ])
    expect(facts.knobs.aspect_ratio.value).toBe('16:9')
    expect(facts.knobs.duration.value).toBe(24)
  })

  it('reads the draft value when the user changed the control, else the default', () => {
    const w = workflow([integer(), select()])
    const facts = computeRemoteFacts(rc, { workflowId: 'wf1', settings: { wf1: { num_frames: 8 } } }, [w])
    expect(facts.knobs.duration.value).toBe(8)
    expect(facts.knobs.aspect_ratio.value).toBe('16:9')
  })

  it('a draft outside the control limits makes the knob unavailable with the control message', () => {
    const facts = computeRemoteFacts(rc, { workflowId: 'wf1', settings: { wf1: { num_frames: 999 } } }, [workflow([integer()])])
    expect(facts.knobs.duration).toMatchObject({ available: false, value: 999 })
    expect(facts.knobs.duration.reason).toBe('Frames must be a whole number from 1 to 120.')
  })

  it('a workflow without either control says so per knob', () => {
    const facts = computeRemoteFacts(rc, { workflowId: 'wf1', settings: {} }, [workflow([select({ name: 'sampler', label: 'Sampler', options: ['euler'] })])])
    expect(facts.knobs.duration.reason).toBe('My Wan workflow has no duration control.')
    expect(facts.knobs.aspect_ratio.reason).toBe('My Wan workflow has no aspect ratio control.')
  })

  it('when the workflow list could not be read, both knobs are unavailable with that reason', () => {
    const facts = computeRemoteFacts(rc, { workflowId: 'wf1', settings: {} }, null)
    expect(facts.knobs.duration).toMatchObject({ available: false, reason: REMOTE_UNREADABLE_REASON })
    expect(facts.knobs.aspect_ratio).toMatchObject({ available: false, reason: REMOTE_UNREADABLE_REASON })
  })

  it('with no workflow chosen in the block, the knobs say to choose one', () => {
    const facts = computeRemoteFacts(rc, { workflowId: null, settings: {} }, [workflow([integer()])])
    expect(facts.knobs.duration.reason).toBe('Choose a workflow in Remote ComfyUI.')
    expect(facts.knobs.aspect_ratio.reason).toBe('Choose a workflow in Remote ComfyUI.')
  })

  it('a saved workflow that is not in the list says so', () => {
    const facts = computeRemoteFacts(rc, { workflowId: 'gone', settings: {} }, [workflow([integer()])])
    expect(facts.knobs.duration.reason).toBe('The workflow saved in Remote ComfyUI is not in the pod list.')
  })
})

describe('knob display and substitution', () => {
  const dur = { available: true, value: 15, auto: false, reason: null } as const
  const autoDur = { available: true, value: -1, auto: true, reason: null } as const
  const ar = { available: true, value: '4:3', auto: false, reason: null } as const

  it('formats a knob for the row and for the prompt', () => {
    expect(knobDisplay('duration', dur)).toBe('15 s')
    expect(knobDisplay('duration', autoDur)).toBe('auto')
    expect(knobDisplay('aspect_ratio', ar)).toBe('4:3')
    expect(knobSubstitution('duration', dur)).toBe('15 seconds')
    expect(knobSubstitution('duration', autoDur)).toBe('auto')
    expect(knobSubstitution('aspect_ratio', ar)).toBe('4:3')
  })

  it('substitutes only the tokens with an available value; unknown tokens stay literal', () => {
    const text = 'a {duration} clip in {aspect_ratio} and a {steps} render'
    expect(substituteContextTokens(text, { duration: dur, aspect_ratio: ar })).toBe('a 15 seconds clip in 4:3 and a {steps} render')
  })

  it('an unavailable knob leaves its token literal', () => {
    const off = { available: false, value: null, auto: false, reason: 'x' } as const
    expect(substituteContextTokens('{duration} forever', { duration: off })).toBe('{duration} forever')
  })
})

describe('contextPreamble', () => {
  const facts = computeLedgerFacts(CATALOG_BOTH, t2v, { provider: 'kie', model: 'seedance-2', params: null })
  const t2iFacts = computeLedgerFacts(CATALOG_BOTH, t2i, { provider: 'kie', model: 'seedream-5-pro', params: null })

  it('lists only the switched-on available facts, delimited for the model', () => {
    expect(contextPreamble(facts, { duration: true, aspect_ratio: true })).toBe(
      '\n\n[Downstream generation settings]\n- Duration: 5 seconds\n- Aspect ratio: 16:9\nWrite content that fits these limits.',
    )
    expect(contextPreamble(facts, { duration: false, aspect_ratio: true })).toBe(
      '\n\n[Downstream generation settings]\n- Aspect ratio: 16:9\nWrite content that fits these limits.',
    )
  })

  it('a fact the consumer cannot provide never enters the preamble', () => {
    expect(contextPreamble(t2iFacts, { duration: true, aspect_ratio: true })).toBe(
      '\n\n[Downstream generation settings]\n- Aspect ratio: 1:1\nWrite content that fits these limits.',
    )
  })

  it('nothing switched on, or no consumer: no preamble', () => {
    expect(contextPreamble(facts, { duration: false, aspect_ratio: false })).toBeNull()
    expect(contextPreamble(null, { duration: true, aspect_ratio: true })).toBeNull()
  })
})

describe('contextSignature', () => {
  it('keys on the consumer and both effective values, and is stable without a consumer', () => {
    const a = computeLedgerFacts(CATALOG_BOTH, t2v, { provider: 'kie', model: 'seedance-2', params: null })
    const b = computeLedgerFacts(CATALOG_BOTH, t2v, {
      provider: 'kie', model: 'seedance-2', params: { duration: 10, resolution: null, aspect_ratio: null, settings: {} },
    })
    expect(contextSignature(null)).toBe('none')
    expect(contextSignature(a)).toBe(contextSignature(computeLedgerFacts(CATALOG_BOTH, t2v, { provider: 'kie', model: 'seedance-2', params: null })))
    expect(contextSignature(a)).not.toBe(contextSignature(b))
  })
})

describe('normalizeDownstreamContext', () => {
  it('defaults to no consumer and both facts off', () => {
    expect(DEFAULT_DOWNSTREAM_CONTEXT).toEqual({ consumer: null, facts: { duration: false, aspect_ratio: false } })
    expect(normalizeDownstreamContext(undefined)).toEqual(DEFAULT_DOWNSTREAM_CONTEXT)
    expect(normalizeDownstreamContext('garbage')).toEqual(DEFAULT_DOWNSTREAM_CONTEXT)
  })

  it('keeps a picked consumer id and only boolean-true facts', () => {
    expect(normalizeDownstreamContext({ consumer: 'b1', facts: { duration: true, aspect_ratio: 'yes' } }))
      .toEqual({ consumer: 'b1', facts: { duration: true, aspect_ratio: false } })
    expect(normalizeDownstreamContext({ consumer: 42 })).toEqual(DEFAULT_DOWNSTREAM_CONTEXT)
  })

  it('CONTEXT_KNOBS is exactly the two v1 knobs', () => {
    expect(CONTEXT_KNOBS).toEqual(['duration', 'aspect_ratio'])
  })
})

describe('computeDeclaredFacts', () => {
  const declared = { blockId: 'b3', type: 'vllmOmniH3Video', label: 'vLLM-Omni H3 Video' }
  const both: Partial<Record<'duration' | 'aspect_ratio', ContextFact>> = {
    duration: { key: 'params', path: 'duration', default: 5 },
    aspect_ratio: { key: 'params', path: 'aspect_ratio', default: '16:9' },
  }

  it('reads the stored values, defaulting what is unset', () => {
    const facts = computeDeclaredFacts(declared, both, { params: { duration: 12, aspect_ratio: '4:3' } })
    expect(facts.family).toBe('declared')
    expect(facts.summary).toBeNull()
    expect(facts.knobs.duration).toEqual({ available: true, value: 12, auto: false, reason: null })
    expect(facts.knobs.aspect_ratio).toEqual({ available: true, value: '4:3', auto: false, reason: null })
    // Nothing stored: the declared defaults.
    const defaults = computeDeclaredFacts(declared, both, {})
    expect(defaults.knobs.duration.value).toBe(5)
    expect(defaults.knobs.aspect_ratio.value).toBe('16:9')
  })

  it('a fact with no stored value and no declared default is unavailable with its reason', () => {
    const facts = computeDeclaredFacts(declared, { duration: { key: 'params', path: 'duration' } }, {})
    expect(facts.knobs.duration.available).toBe(false)
    expect(facts.knobs.duration.reason).toBe('vLLM-Omni H3 Video has no duration set.')
  })

  it('an undeclared knob says the block does not expose it', () => {
    const facts = computeDeclaredFacts(declared, { duration: { key: 'params', path: 'duration', default: 5 } }, {})
    expect(facts.knobs.duration.value).toBe(5)
    expect(facts.knobs.aspect_ratio.available).toBe(false)
    expect(facts.knobs.aspect_ratio.reason).toBe('vLLM-Omni H3 Video does not expose aspect ratio.')
  })

  it('a stored value of the wrong type falls back to the declared default', () => {
    const facts = computeDeclaredFacts(declared, both, { params: { duration: 'twelve', aspect_ratio: 16 } })
    expect(facts.knobs.duration.value).toBe(5)
    expect(facts.knobs.aspect_ratio.value).toBe('16:9')
  })

  it('a dotted path walks into the stored value', () => {
    const facts = computeDeclaredFacts(declared, { duration: { key: 'params', path: 'settings.clip.duration' } },
      { params: { settings: { clip: { duration: 8 } } } })
    expect(facts.knobs.duration).toEqual({ available: true, value: 8, auto: false, reason: null })
  })
})