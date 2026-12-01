/**
 * A block that only passes an input on (Image Loader's text) is a source of it
 * only when a block before it provides it. Otherwise a generation block would
 * hide its own prompt, and run with an empty one.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { PipelineProvider, usePipeline } from './pipeline-context'
import { PipelineTabsProvider } from './tabs-context'
import { PORT_IMAGE, PORT_TEXT, getNodeType, registerBlockDef, type BlockDef } from './registry'
import { walkBlocks } from './tree-utils'

const block = (type: string, def: Partial<BlockDef>): BlockDef => ({
  type, label: type, description: '', size: 'sm', canStart: true, inputs: [], outputs: [], component: () => null, ...def,
})
const text = (required = false) => ({ name: 'text', kind: PORT_TEXT, required })
const loader = {
  inputs: [text()],
  outputs: [{ name: 'image', kind: PORT_IMAGE }, { name: 'text', kind: PORT_TEXT }],
}

beforeAll(() => {
  registerBlockDef(block('fo_writer', { outputs: [{ name: 'text', kind: PORT_TEXT }] }))
  registerBlockDef(block('fo_loader', { ...loader, forwards: [{ fromInput: 'text', toOutput: 'text', when: 'if_present' }] }))
  registerBlockDef(block('fo_default', { ...loader, forwards: [{ fromInput: 'text', toOutput: 'text' }] }))
  registerBlockDef(block('fo_always', { ...loader, forwards: [{ fromInput: 'text', toOutput: 'text', when: 'always' }] }))
  registerBlockDef(block('fo_gen', { canStart: false, inputs: [{ name: 'image', kind: PORT_IMAGE, required: false }, text()] }))
  registerBlockDef(block('fo_needs', { canStart: false, inputs: [text(true)] }))
  if (!getNodeType('hitl')) {
    const ports = [{ name: 'image', kind: PORT_IMAGE, required: false }, text()]
    registerBlockDef(block('hitl', { canStart: false, inputs: ports, outputs: ports }))
  }
})

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
})

let tab = 0
function setup(...blocks: Array<string | Record<string, unknown>>) {
  const flowJson = JSON.stringify({
    name: 't', version: 2, schema_version: 3, created_at: '',
    blocks: blocks.map((b) => (typeof b === 'string' ? { type: b } : b)),
  })
  const tabId = `fo-${++tab}`
  const wrapper = ({ children }: { children: ReactNode }) => (
    <PipelineTabsProvider>
      <PipelineProvider tabId={tabId} flowJson={flowJson}>{children}</PipelineProvider>
    </PipelineTabsProvider>
  )
  const { result } = renderHook(() => usePipeline(), { wrapper })
  const ids = [...walkBlocks(result.current.pipeline.blocks)].map((b) => b.id)
  const last = ids[ids.length - 1]
  const indexes = (found: Array<{ blockId: string }>) => found.map((p) => ids.indexOf(p.blockId))
  return {
    api: () => result.current, ids, last,
    sources: () => indexes(result.current.getUpstreamProducers(last, PORT_TEXT)),
    reads: () => indexes(result.current.getPortSources(last, 'text')),
  }
}

describe('a block that only passes text on', () => {
  it.each(['fo_loader', 'fo_default'])('%s is not a text source on its own, and still gives its image', (type) => {
    const flow = setup(type, 'fo_gen')
    expect(flow.sources()).toEqual([])
    expect(flow.reads()).toEqual([])
    expect(flow.api().getUpstreamProducers(flow.last, PORT_IMAGE)).toHaveLength(1)
    expect(flow.api().getDownstreamConsumers(flow.ids[0], PORT_TEXT)).toEqual([])
  })

  it('is a text source when a block before it provides text, as before', () => {
    const flow = setup('fo_writer', 'fo_loader', 'fo_gen')
    expect(flow.sources()).toEqual([0, 1])
    expect(flow.reads()).toEqual([1])
  })

  it('needs the text before it, from an enabled block that really has it', () => {
    expect(setup('fo_loader', 'fo_writer', 'fo_gen').sources()).toEqual([1])
    expect(setup('fo_loader', 'fo_loader', 'fo_gen').sources()).toEqual([])
    expect(setup({ type: 'fo_writer', disabled: true }, 'fo_loader', 'fo_gen').sources()).toEqual([])
    expect(setup('fo_writer', 'fo_loader', 'fo_loader', 'fo_gen').sources()).toEqual([0, 1, 2])
  })

  it('looks at the blocks before a branch', () => {
    const branch = (...before: string[]) => [
      ...before.slice(0, -1), { type: before[before.length - 1], branches: [[{ type: 'fo_gen' }]] },
    ]
    expect(setup(...branch('fo_loader')).sources()).toEqual([])
    expect(setup(...branch('fo_writer', 'fo_loader')).sources()).toEqual([0, 1])
  })

  it('stays a source when it always writes its output', () => {
    expect(setup('fo_always', 'fo_gen').sources()).toEqual([0])
  })

  it('Human in the Loop passes on only what reached the block before it', () => {
    expect(setup('fo_loader', 'hitl', 'fo_gen').sources()).toEqual([])
    expect(setup('fo_writer', 'fo_loader', 'hitl', 'fo_gen').sources()).toEqual([0, 1, 2])
  })

  it('does not satisfy a block that needs text', () => {
    const alone = setup('fo_loader', 'fo_needs')
    expect(alone.api().isBlockReady(alone.last)).toBe(false)
    const fed = setup('fo_writer', 'fo_loader', 'fo_needs')
    expect(fed.api().isBlockReady(fed.last)).toBe(true)
  })

  it.each([[['fo_loader', 'fo_gen']], [['fo_loader', 'hitl', 'fo_gen']]])(
    'does not give text left from an earlier run, once nothing provides it: %j', (blocks) => {
      const flow = setup(...blocks)
      act(() => {
        for (const id of flow.ids.slice(0, -1)) {
          flow.api().setBlockOutput(id, 'text', 'an old prompt')
          flow.api().setBlockOutput(id, 'image', '/outputs/a.png')
        }
      })
      expect(flow.api().getInputsForBlock(flow.last)).toEqual({ image: '/outputs/a.png' })
      expect(flow.api().getUpstreamProducerValues(flow.last, PORT_TEXT)).toEqual([])
    })

  it('still passes text on when a block before it provides it', () => {
    const flow = setup('fo_writer', 'fo_loader', 'fo_gen')
    act(() => {
      flow.api().setBlockOutput(flow.ids[0], 'text', 'a red fox')
      flow.api().setBlockOutput(flow.ids[1], 'text', 'a red fox')
    })
    expect(flow.api().getInputsForBlock(flow.last)).toEqual({ text: 'a red fox' })
  })

  it('leaves the add-block menu as it was', () => {
    expect(setup('fo_loader').api().getAddableTypes().map((d) => d.type)).toEqual(expect.arrayContaining(['fo_gen', 'fo_needs']))
  })
})
