/**
 * AddToReferencesButton: on a generated image of a character, a menu that adds
 * the image to the character's references or puts it in place of one of them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const toastSuccess = vi.fn()
const toastError = vi.fn()
vi.mock('sonner', () => ({ toast: { success: (...a: unknown[]) => toastSuccess(...a), error: (...a: unknown[]) => toastError(...a) } }))
const fetchImageFile = vi.fn()
const addToReferences = vi.fn()
vi.mock('@/lib/characters/add-to-references', () => ({
  fetchImageFile: (...a: unknown[]) => fetchImageFile(...a),
  addToReferences: (...a: unknown[]) => addToReferences(...a),
}))
vi.mock('@/lib/byok/probe-media', () => ({ probeMedia: async () => ({ width: 3, height: 4 }) }))

import { AddToReferencesButton } from './add-to-references-button'
import type { Character, CharacterMedia } from '@/lib/characters/types'
import type { BlockResult, RunEntry } from '@/lib/types'

const media = (id: string, kind: CharacterMedia['kind'] = 'image'): CharacterMedia => ({
  id, kind, label: `${id}.png`, description: '', local: `/outputs/characters/c/${id}.png`, size_bytes: 1, width: 1, height: 1,
  duration_s: null, position: 0, created_at: '',
})
const ANA: Character = {
  id: 'c', name: 'Ana', description: '', created_at: '', updated_at: '', default_face_id: 'face', default_audio_id: null, sheet_id: null,
  media: [media('face'), media('side'), media('clip', 'video')],
}
const run = (kind: 'image' | 'video'): RunEntry => ({
  id: 'run-1', name: 'Pipeline Run', status: 'completed', duration_ms: 1000, flow_snapshot: { blocks: [] }, created_at: new Date().toISOString(),
  block_results: [{
    block_index: 0, block_type: 'imageToImage', block_label: 'Image to Image', status: 'completed',
    outputs: { out: { kind, value: { kind: `${kind}-ref`, local: `/outputs/byok/gen.${kind === 'image' ? 'png' : 'mp4'}` } } },
  } as BlockResult],
} as RunEntry)
const ACTIONS = { uploadMedia: vi.fn(), reorderMedia: vi.fn(), update: vi.fn(), removeMedia: vi.fn() }
const FILE = new File(['x'], 'gen.png', { type: 'image/png' })

function openMenu() {
  const trigger = screen.getByRole('button', { name: 'Add Pipeline Run to references' })
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false })
  return trigger
}

beforeEach(() => {
  vi.clearAllMocks()
  fetchImageFile.mockResolvedValue(FILE)
  addToReferences.mockResolvedValue(ANA)
})

describe('AddToReferencesButton', () => {
  it('shows nothing for a run without an image', () => {
    const { container } = render(<AddToReferencesButton run={run('video')} character={ANA} actions={ACTIONS} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('adds the image after the existing references', async () => {
    render(<AddToReferencesButton run={run('image')} character={ANA} actions={ACTIONS} />)
    openMenu()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Add to references' }))
    await waitFor(() => expect(addToReferences).toHaveBeenCalledWith(ANA, FILE, { width: 3, height: 4 }, ACTIONS, null))
    expect(fetchImageFile).toHaveBeenCalledWith('/outputs/byok/gen.png')
    expect(toastSuccess).toHaveBeenCalledWith('Added to Ana’s references.')
  })

  it('lists only the image references to replace, and replaces the one picked', async () => {
    render(<AddToReferencesButton run={run('image')} character={ANA} actions={ACTIONS} />)
    openMenu()
    const items = await screen.findAllByRole('menuitem', { name: /^Replace / })
    expect(items.map((i) => i.getAttribute('aria-label'))).toEqual(['Replace face.png (the face)', 'Replace side.png'])
    fireEvent.click(items[1])
    await waitFor(() => expect(addToReferences).toHaveBeenCalledWith(ANA, FILE, { width: 3, height: 4 }, ACTIONS, 'side'))
    expect(toastSuccess).toHaveBeenCalledWith('Replaced side.png in Ana’s references.')
  })

  it('says why when it fails', async () => {
    fetchImageFile.mockRejectedValueOnce(new Error('Could not read the image (HTTP 404).'))
    render(<AddToReferencesButton run={run('image')} character={ANA} actions={ACTIONS} />)
    openMenu()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Add to references' }))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Could not add it to Ana’s references: Could not read the image (HTTP 404).'))
    expect(addToReferences).not.toHaveBeenCalled()
  })

  it('keeps menu clicks from reaching the tile under it', async () => {
    const onTileClick = vi.fn()
    render(<div onClick={onTileClick}><AddToReferencesButton run={run('image')} character={ANA} actions={ACTIONS} /></div>)
    openMenu()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Add to references' }))
    await waitFor(() => expect(addToReferences).toHaveBeenCalled())
    expect(onTileClick).not.toHaveBeenCalled()
  })
})
