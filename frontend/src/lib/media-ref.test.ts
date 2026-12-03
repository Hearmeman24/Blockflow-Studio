import { describe, expect, it } from 'vitest'
import * as image from './image-ref'
import * as video from './video-ref'
import { audioUrls } from './media-ref'

const kinds = [
  { name: 'image', kind: 'image-ref', other: 'video-ref', urls: image },
  { name: 'video', kind: 'video-ref', other: 'image-ref', urls: video },
  { name: 'audio', kind: 'audio-ref', other: 'video-ref', urls: audioUrls },
] as const

describe.each(kinds)('$name ref URL helpers', ({ kind, other, urls }) => {
  const both = { kind, local: '/outputs/a', url: 'https://x.test/a' }
  const localOnly = { kind, local: '/outputs/b' }
  const publicOnly = { kind, local: '', url: 'https://x.test/c' }

  it('backend-resolvable prefers the local file, else the public URL', () => {
    expect(urls.toBackendResolvableUrls([both, localOnly, publicOnly])).toEqual(['/outputs/a', '/outputs/b', 'https://x.test/c'])
  })

  it('public drops entries that are only local', () => {
    expect(urls.toPublicUrls([both, localOnly, ' https://x.test/s ', '/outputs/s'])).toEqual(['https://x.test/a', 'https://x.test/s'])
    expect(urls.toPublicUrl(localOnly)).toBeUndefined()
  })

  it('display prefers local, flattens nested arrays and trims strings', () => {
    expect(urls.toDisplayUrls([[both], [[publicOnly]], '  /outputs/s  ', '', null, 42])).toEqual(['/outputs/a', 'https://x.test/c', '/outputs/s'])
    expect(urls.toDisplayUrl([])).toBeUndefined()
  })

  it('ignores refs of another kind', () => {
    expect(urls.toDisplayUrls([{ kind: other, local: '/outputs/x' }])).toEqual([])
  })
})
