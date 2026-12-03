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

describe('rules that keep a small model on track', () => {
  const FREE_FORM = ['Seedance', 'Kling', 'Wan', 'Seedream', 'GPT Image 2.6', 'Krea 2']

  it.each(FREE_FORM.filter((name) => name !== 'Krea 2'))('%s: use every named reference', (name) => {
    expect(content(name)).toContain('Every reference the user names must appear in the prompt')
  })

  it('Krea 2 never mentions an image that only shows what a person looks like', () => {
    expect(content('Krea 2')).not.toContain('must appear in the prompt')
    expect(content('Krea 2')).toContain("Don't mention that image or its name")
  })

  it.each(FREE_FORM)('%s: keep these notes out of the prompt', (name) => {
    expect(content(name)).toContain("Never copy their headings into the prompt")
    expect(content(name)).toContain('Leave out anything that doesn\'t apply')
  })

  it.each(['Seedance', 'Kling', 'Wan'])('%s: an image is a start image only if the user says so, and cuts are opt-in', (name) => {
    expect(content(name)).toContain('only if the user says so. Any other image is a reference')
    expect(content(name)).toContain('Use one shot unless the user asks for several shots or cuts')
  })

  it.each(['MiniMax H3 FL2VA', 'MiniMax H3 Ref2VA'])('%s: Shot 1 has no time', (name) => {
    expect(content(name)).toContain('[Shot 1] never has a time')
  })

  it('FL2VA: the field starts with [Shot 1], and the line with two images has no brackets', () => {
    const text = content('MiniMax H3 FL2VA')
    expect(text).toContain('The first characters of this field are always "[Shot 1] "')
    expect(text).toContain('has no angle or square brackets')
    expect(text).toContain('full stop')
  })

  it('Ref2VA: appearance and voice references are not exact frames or copied sound', () => {
    const text = content('MiniMax H3 Ref2VA')
    expect(text).toContain('<Audio 1>: reference - ')
    expect(text).toContain('[reference generation + audio reference]')
    expect(text).toContain('Use keyframe completion only if the user says an image is an exact frame')
    expect(text).toContain('Use audio reuse, fully_copy or partially_copy only if the user asks to keep the recording itself')
  })

  it('Ref2VA: the description is full length and names the reference audio where it is heard', () => {
    expect(content('MiniMax H3 Ref2VA')).toContain('Write at least 350 words')
    expect(content('MiniMax H3 Ref2VA')).toContain('in the same sentence as the line it is used for')
  })

  it('GPT Image 2.6 names the item to change, not only the image', () => {
    expect(content('GPT Image 2.6')).toContain('Start with "Change only", then the item, where it is and the name of its image')
  })

  it('Seedance puts each line of dialogue in its shot', () => {
    expect(content('Seedance')).toContain('Put each line of dialogue in the shot where it is spoken')
  })

  it('Krea 2 makes up no features for a trigger word', () => {
    expect(content('Krea 2')).toContain("don't add a face, hair, skin, build or marks")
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
