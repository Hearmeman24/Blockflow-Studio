import { describe, expect, it } from 'vitest'
import { upstreamPromptIssue } from './use-upstream-prompt'

const base = { source: '1 · Prompt Writer', required: true, maxLength: 10, where: 'Seedream on Kie' }

describe('upstreamPromptIssue', () => {
  it('names the source block for an empty prompt the model requires', () => {
    expect(upstreamPromptIssue('', base)).toBe(
      'The prompt from "1 · Prompt Writer" is empty. Check that block, or turn off "Use the upstream prompt" and write one here.',
    )
  })
  it('accepts an empty prompt when the model makes it optional', () => {
    expect(upstreamPromptIssue('', { ...base, required: false })).toBeNull()
  })
  it('says how long the prompt is and what the model takes', () => {
    expect(upstreamPromptIssue('x'.repeat(1234), { ...base, maxLength: 1000 })).toBe(
      'The prompt from "1 · Prompt Writer" is 1,234 characters; Seedream on Kie takes up to 1,000. '
      + 'Shorten it in that block, or turn off "Use the upstream prompt".',
    )
  })
  it('falls back to "the upstream block" without a source label, and passes a prompt within limits', () => {
    expect(upstreamPromptIssue('', { ...base, source: null })).toMatch(/^The prompt from the upstream block is empty/)
    expect(upstreamPromptIssue('ok', base)).toBeNull()
    expect(upstreamPromptIssue('x'.repeat(50), { ...base, maxLength: null })).toBeNull()
  })
})
