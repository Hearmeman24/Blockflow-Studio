/**
 * Turn a generated image into one of a character's reference images, through
 * the same calls the References tab uses (`useCharacters`): upload it, and to
 * replace a reference, put it in that reference's place, hand it the face if
 * the old one was the face, then remove the old one. The old one goes last,
 * so a failed upload or reorder leaves every reference the character had.
 */
import { mediaOfKind, type CharactersState } from './use-characters'
import type { Character, CharacterMediaMeta } from './types'

export type ReferenceActions = Pick<CharactersState, 'uploadMedia' | 'reorderMedia' | 'update' | 'removeMedia'>

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif',
}

/** The URL's decoded last path segment, with an extension from `type` when it has none. */
export function fileNameFromUrl(url: string, type: string): string {
  const ext = EXTENSIONS[type] ?? 'png'
  let base = ''
  try {
    const path = new URL(url, 'http://local').pathname
    base = decodeURIComponent(path.split('/').filter(Boolean).pop() ?? '')
  } catch {
    base = ''
  }
  if (!base) return `generated.${ext}`
  return /\.[a-z0-9]{2,5}$/i.test(base) ? base : `${base}.${ext}`
}

/** Fetch a generated image as a File, ready for `uploadMedia`. */
export async function fetchImageFile(url: string, fetcher: typeof fetch = fetch): Promise<File> {
  const res = await fetcher(url)
  if (!res.ok) throw new Error(`Could not read the image (HTTP ${res.status}).`)
  const blob = await res.blob()
  if (!blob.type.startsWith('image/')) throw new Error(`The file at ${url} is not an image.`)
  return new File([blob], fileNameFromUrl(url, blob.type), { type: blob.type })
}

/**
 * Add `file` to the character's images, after the others, or in place of
 * `replaceId`. Resolves with the character as the server last returned it.
 */
export async function addToReferences(
  character: Character,
  file: File,
  meta: CharacterMediaMeta,
  actions: ReferenceActions,
  replaceId: string | null = null,
): Promise<Character> {
  const { id } = character
  const { media, character: added } = await actions.uploadMedia(id, file, 'image', meta)
  const ids = mediaOfKind(added, 'image').map((m) => m.id)
  if (!replaceId || !ids.includes(replaceId)) return added

  // The new image just before the old one (the order must name every image), then the old one goes.
  const order = ids.filter((m) => m !== media.id).flatMap((m) => (m === replaceId ? [media.id, m] : [m]))
  const reordered = await actions.reorderMedia(id, 'image', order)
  if (reordered.default_face_id === replaceId) await actions.update(id, { default_face_id: media.id })
  return actions.removeMedia(id, replaceId)
}
