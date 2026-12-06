import { describe, expect, it } from 'vitest'
import { thumbnailUrl, THUMB_WIDTH } from './thumbnail'

describe('thumbnailUrl', () => {
  it('points an /outputs file at the thumbnail route', () => {
    expect(thumbnailUrl('/outputs/byok/a_1.png')).toBe(`/api/thumbs?path=%2Foutputs%2Fbyok%2Fa_1.png&w=${THUMB_WIDTH}`)
  })

  it('takes a width', () => {
    expect(thumbnailUrl('/outputs/v.mp4', 1024)).toBe('/api/thumbs?path=%2Foutputs%2Fv.mp4&w=1024')
  })

  it('keeps an already-encoded path as it is, once', () => {
    expect(thumbnailUrl('/outputs/chars/Screenshot%201.png')).toBe(
      `/api/thumbs?path=%2Foutputs%2Fchars%2FScreenshot%25201.png&w=${THUMB_WIDTH}`,
    )
  })

  it('drops a media fragment such as #t=0.1', () => {
    expect(thumbnailUrl('/outputs/v.mp4#t=0.1')).toBe(`/api/thumbs?path=%2Foutputs%2Fv.mp4&w=${THUMB_WIDTH}`)
  })

  it.each(['https://cdn.example/a.png', 'blob:http://x/1', 'data:image/png;base64,xx', '', '/api/other.png', '/outputs/'])(
    'has none for %j',
    (url) => {
      expect(thumbnailUrl(url)).toBeNull()
    },
  )
})
