import { beforeEach, describe, expect, it, vi } from 'vitest'
import { addToReferences, fetchImageFile, fileNameFromUrl, type ReferenceActions } from './add-to-references'
import type { Character, CharacterMedia } from './types'

const image = (id: string, position: number): CharacterMedia => ({
  id, kind: 'image', label: `${id}.png`, description: '', local: `/outputs/characters/c/${id}.png`, size_bytes: 1, width: 1, height: 1,
  duration_s: null, position, created_at: '',
})
const character = (ids: string[], face: string | null = ids[0] ?? null): Character => ({
  id: 'c', name: 'Ana', description: '', created_at: '', updated_at: '', default_face_id: face, default_audio_id: null, sheet_id: null,
  media: ids.map((id, i) => image(id, i)),
})

function fakeActions(start: Character): ReferenceActions & { calls: string[] } {
  let current = start
  const calls: string[] = []
  return {
    calls,
    uploadMedia: vi.fn(async (_id, file: File) => {
      calls.push(`upload ${file.name}`)
      const added = image('new', current.media.length)
      current = { ...current, media: [...current.media, added], default_face_id: current.default_face_id ?? 'new' }
      return { media: added, character: current }
    }),
    reorderMedia: vi.fn(async (_id, _kind, ids: string[]) => {
      calls.push(`reorder ${ids.join(',')}`)
      // As the backend: the order names every image of the character, each once.
      const have = current.media.filter((m) => m.kind === 'image').map((m) => m.id)
      if ([...ids].sort().join() !== [...have].sort().join()) throw new Error("ids must be exactly this character's image media ids, each once")
      current = { ...current, media: ids.map((id, i) => ({ ...current.media.find((m) => m.id === id)!, position: i })) }
      return current
    }),
    update: vi.fn(async (_id, patch) => {
      calls.push(`update ${JSON.stringify(patch)}`)
      current = { ...current, ...patch }
      return current
    }),
    removeMedia: vi.fn(async (_id, mediaId: string) => {
      calls.push(`remove ${mediaId}`)
      current = { ...current, media: current.media.filter((m) => m.id !== mediaId) }
      return current
    }),
  }
}

const file = new File(['x'], 'gen.png', { type: 'image/png' })

beforeEach(() => vi.restoreAllMocks())

describe('addToReferences', () => {
  it('adds the image after the existing ones', async () => {
    const actions = fakeActions(character(['a', 'b']))
    const result = await addToReferences(character(['a', 'b']), file, { width: 2, height: 3 }, actions)
    expect(actions.calls).toEqual(['upload gen.png'])
    expect(actions.uploadMedia).toHaveBeenCalledWith('c', file, 'image', { width: 2, height: 3 })
    expect(result.media.map((m) => m.id)).toEqual(['a', 'b', 'new'])
  })

  it('replaces a reference in its place, removing the old one last', async () => {
    const actions = fakeActions(character(['a', 'b', 'd']))
    const result = await addToReferences(character(['a', 'b', 'd']), file, {}, actions, 'b')
    expect(actions.calls).toEqual(['upload gen.png', 'reorder a,new,b,d', 'remove b'])
    expect(result.media.map((m) => m.id)).toEqual(['a', 'new', 'd'])
    expect(result.default_face_id).toBe('a')
  })

  it('makes the new image the face when it replaces the face', async () => {
    const actions = fakeActions(character(['a', 'b'], 'a'))
    const result = await addToReferences(character(['a', 'b'], 'a'), file, {}, actions, 'a')
    expect(actions.calls).toEqual(['upload gen.png', 'reorder new,a,b', 'update {"default_face_id":"new"}', 'remove a'])
    expect(result.default_face_id).toBe('new')
    expect(result.media.map((m) => m.id)).toEqual(['new', 'b'])
  })

  it('removes nothing when the upload fails', async () => {
    const actions = fakeActions(character(['a', 'b']))
    vi.mocked(actions.uploadMedia).mockRejectedValueOnce(new Error('disk full'))
    await expect(addToReferences(character(['a', 'b']), file, {}, actions, 'b')).rejects.toThrow('disk full')
    expect(actions.removeMedia).not.toHaveBeenCalled()
    expect(actions.reorderMedia).not.toHaveBeenCalled()
  })

  it('keeps the new image when the reference to replace is already gone', async () => {
    const actions = fakeActions(character(['a']))
    const result = await addToReferences(character(['a']), file, {}, actions, 'gone')
    expect(actions.calls).toEqual(['upload gen.png'])
    expect(result.media.map((m) => m.id)).toEqual(['a', 'new'])
  })
})

describe('fileNameFromUrl', () => {
  it('takes the decoded last path segment', () => {
    expect(fileNameFromUrl('/outputs/runs/2026/caf%C3%A9%201.png?v=2', 'image/png')).toBe('café 1.png')
  })
  it('adds an extension from the type when the name has none', () => {
    expect(fileNameFromUrl('https://cdn.example/abc', 'image/webp')).toBe('abc.webp')
  })
  it('falls back to a generic name', () => {
    expect(fileNameFromUrl('/', 'image/jpeg')).toBe('generated.jpg')
  })
})

/** jsdom's Blob does not go into Node's Response, so a plain stand-in. */
const response = (body: Blob, status = 200) => ({ ok: status < 400, status, blob: async () => body }) as Response

describe('fetchImageFile', () => {
  it('returns the response as a named File', async () => {
    const fetcher = vi.fn(async () => response(new Blob(['png'], { type: 'image/png' })))
    const result = await fetchImageFile('/outputs/x/gen.png', fetcher)
    expect(fetcher).toHaveBeenCalledWith('/outputs/x/gen.png')
    expect(result.name).toBe('gen.png')
    expect(result.type).toBe('image/png')
    expect(result.size).toBe(3)
  })

  it('says why when the image cannot be read', async () => {
    const fetcher = vi.fn(async () => response(new Blob(['nope']), 404))
    await expect(fetchImageFile('/outputs/x/gen.png', fetcher)).rejects.toThrow('Could not read the image (HTTP 404).')
  })

  it('refuses a response that is not an image', async () => {
    const fetcher = vi.fn(async () => response(new Blob(['<html>'], { type: 'text/html' })))
    await expect(fetchImageFile('/outputs/x/gen.png', fetcher)).rejects.toThrow('is not an image')
  })
})
