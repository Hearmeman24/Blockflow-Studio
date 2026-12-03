/**
 * Reads a block route's JSON answer. A proxy hang-up or a plain-text server
 * error is not JSON: it becomes `{ ok: false, error }` with an excerpt of the
 * body, so the user sees what went wrong instead of a SyntaxError.
 */
export async function readJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    const excerpt = text.slice(0, 240).trim() || `HTTP ${res.status}`
    return { ok: false, error: `Non-JSON response (${res.status}): ${excerpt}` }
  }
}
