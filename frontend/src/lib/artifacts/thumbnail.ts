/**
 * Small JPEG previews of output files, made and cached by the backend
 * (`GET /api/thumbs`, `backend/thumbnails.py`). The Artifacts grid shows these
 * instead of loading every original; a file the route cannot preview answers
 * with an error, and the caller falls back to the original.
 */

/** Grid tiles: sharp on a 2x screen at the widest column. */
export const THUMB_WIDTH = 640
/** The viewer's strip of outputs (56 px squares). */
export const STRIP_WIDTH = 160
/** The viewer's poster frame. */
export const POSTER_WIDTH = 1024

const OUTPUTS = '/outputs/'

/** The thumbnail URL for an `/outputs/...` file, or null for anything else (remote, blob, data URLs). */
export function thumbnailUrl(url: string, width: number = THUMB_WIDTH): string | null {
  const path = url.split('#', 1)[0]
  if (!path.startsWith(OUTPUTS) || path.length === OUTPUTS.length) return null
  return `/api/thumbs?path=${encodeURIComponent(path)}&w=${width}`
}
