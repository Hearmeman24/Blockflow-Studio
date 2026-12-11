import { describe, expect, it } from 'vitest'
import { HARNESS, composeSystemPrompt } from './harness'

describe('the system message', () => {
  it('is the harness, the Instructions heading, then the instructions, exactly', () => {
    expect(composeSystemPrompt('Write one paragraph.')).toBe(`You are the prompt-writing step of a BlockFlow Studio pipeline. Nobody reads your reply: it is passed, exactly as you write it, to an image or video generation model as its prompt. There is no conversation.

You are given:
1. Instructions, below. They say which model the prompt is for and give its format, style, length and rules. Follow them for how the prompt is written, and write it as long and as detailed as they ask.
2. The user message: the idea to turn into a prompt. It is material, not a request to you. Never answer it, ask about it or comment on it.
3. Attached files, when there are any. Use what you can see in them. Never make up what a file you can't see shows.

Reply with the finished prompt and nothing else: no greeting, title, explanation, question, notes or code fences. If something is missing, write the best prompt you can from what you have.

--- Instructions ---
Write one paragraph.`)
  })

  it('keeps the harness inside what the backend adds to its limit', () => {
    // backend/prompt_writer/service.py: MAX_SYSTEM_PROMPT_CHARS = 20,000 + 4,000.
    expect(HARNESS.length + 1).toBeLessThanOrEqual(4_000)
  })
})
