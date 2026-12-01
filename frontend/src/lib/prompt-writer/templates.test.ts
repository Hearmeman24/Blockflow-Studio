import { describe, expect, it } from 'vitest'
import { MAX_PROMPT_CONTENT_LENGTH } from '@/lib/prompt-library/api'
import { defaultSystemPrompt } from './config'
import { PROMPT_TEMPLATES, matchingTemplate, templatesForMode } from './templates'

const content = (name: string) => PROMPT_TEMPLATES.find((t) => t.name === name)!.content

describe('prompt templates', () => {
  it('offers the agreed templates for each style, in order', () => {
    expect(templatesForMode('video').map((t) => t.name)).toEqual([
      'Seedance', 'Kling', 'Wan', 'MiniMax H3 FL2VA', 'MiniMax H3 Ref2VA',
    ])
    expect(templatesForMode('image').map((t) => t.name)).toEqual(['Seedream', 'GPT Image 2.6', 'Krea 2'])
  })

  it('has unique ids and texts that fit the system prompt and the prompt library', () => {
    expect(new Set(PROMPT_TEMPLATES.map((t) => t.id)).size).toBe(PROMPT_TEMPLATES.length)
    for (const t of PROMPT_TEMPLATES) {
      expect(t.description, t.name).not.toBe('')
      expect(t.content, t.name).toBe(t.content.trim())
      expect(t.content.length, t.name).toBeLessThan(MAX_PROMPT_CONTENT_LENGTH / 2)
      expect(t.content, t.name).not.toContain('undefined')
    }
  })

  it.each(PROMPT_TEMPLATES.map((t) => [t.name, t.content]))(
    '%s stands alone: only the finished prompt, with nothing meant for an agent',
    (_name, text) => {
      expect(text).toContain('Return only the finished prompt')
      expect(text).toMatch(/Never (invent|make up)/)
      expect(text).not.toMatch(/get_model|validate_generation|estimate_cost|BlockFlow|<skill>|\bSKILL\b|`role`/)
      expect(text).not.toMatch(/\[(official|community|untested|third-party)/i)
    },
  )

  it('MiniMax H3 FL2VA keeps the exact opening lines and the three fields in order', () => {
    const text = content('MiniMax H3 FL2VA')
    expect(text).toContain('For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.')
    expect(text).toContain('How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot N) aligns with the S.SS-second mark of the target video.')
    expect(text).toContain('How the reference pictures align with the target video — <Picture 1> (from [Shot N]) aligns with the S.SS-second mark of the target video.')
    expect(text).toMatch(/leave S\.SS/i)
    expect(text).not.toContain('retention_analysis:')
    const fields = ['integrated_multimodal_description:', 'overall_soundscape:', 'non_diegetic_music:'].map((f) => text.indexOf(`\n${f}`))
    expect(fields).not.toContain(-1)
    expect(fields).toEqual([...fields].sort((a, b) => a - b))
  })

  it('MiniMax H3 Ref2VA has the six sections in order and none of the FL2VA lines', () => {
    const text = content('MiniMax H3 Ref2VA')
    const sections = ['subject_definitions:', 'summary:', 'retention_analysis:', 'detailed_description:', 'overall_soundscape:', 'non_diegetic_music:']
      .map((s) => text.indexOf(`\n${s}`))
    expect(sections).not.toContain(-1)
    expect(sections).toEqual([...sections].sort((a, b) => a - b))
    expect(text).not.toContain('How the reference pictures align')
    expect(text).not.toContain('integrated_multimodal_description')
  })
})

describe('matchingTemplate', () => {
  it('finds a template by its exact text, in its own style only', () => {
    const kling = PROMPT_TEMPLATES.find((t) => t.name === 'Kling')!
    expect(matchingTemplate('video', kling.content)).toBe(kling)
    expect(matchingTemplate('image', kling.content)).toBeUndefined()
    expect(matchingTemplate('video', `${kling.content} `)).toBeUndefined()
    expect(matchingTemplate('video', defaultSystemPrompt('video'))).toBeUndefined()
    expect(matchingTemplate('image', '')).toBeUndefined()
  })
})
