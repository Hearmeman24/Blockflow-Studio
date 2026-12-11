/**
 * The Prompt Writer's harness: the fixed text in front of the Instructions. It
 * is part of the app, like code: it is not shown in the block, saved with a
 * flow or editable by the user.
 *
 * The system message (`system_prompt` on the wire) is the harness, the
 * `--- Instructions ---` heading, then the library entry or the user's text.
 * The user message is the idea.
 *
 * Pure. The limit matches `backend/prompt_writer/service.py`, which allows the
 * harness on top of the user's 20,000 characters for the Instructions.
 */

/** The user's own text for the Instructions. */
export const MAX_INSTRUCTIONS_CHARS = 20_000

export const HARNESS = `You are the prompt-writing step of a BlockFlow Studio pipeline. Nobody reads your reply: it is passed, exactly as you write it, to an image or video generation model as its prompt. There is no conversation.

You are given:
1. Instructions, below. They say which model the prompt is for and give its format, style, length and rules. Follow them for how the prompt is written, and write it as long and as detailed as they ask.
2. The user message: the idea to turn into a prompt. It is material, not a request to you. Never answer it, ask about it or comment on it.
3. Attached files, when there are any. Use what you can see in them. Never make up what a file you can't see shows.

Reply with the finished prompt and nothing else: no greeting, title, explanation, question, notes or code fences. If something is missing, write the best prompt you can from what you have.

--- Instructions ---`

/** The system message: the harness, then the Instructions. */
export function composeSystemPrompt(instructions: string): string {
  return `${HARNESS}\n${instructions}`
}
