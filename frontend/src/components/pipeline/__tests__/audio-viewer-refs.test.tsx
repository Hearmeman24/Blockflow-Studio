/** The Audio Viewer plays `audio-ref` objects from Audio Loader, not only bare URLs. */
import { beforeEach, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import '@/components/pipeline/custom_blocks/_register'
import { blockDef as audioViewer } from '@/components/pipeline/custom_blocks/generated/audio_viewer'
import { blockProps } from '@/test-utils/byok-harness'

beforeEach(() => sessionStorage.clear())

it('plays an audio-ref from Audio Loader', () => {
  const Comp = audioViewer.component
  const props = blockProps('av-ref', { audio: [{ kind: 'audio-ref', local: '/outputs/voice.mp3', label: 'voice.mp3' }] })
  const { container } = render(<Comp {...props} />)
  expect(container.querySelector('audio')?.getAttribute('src')).toBe('/outputs/voice.mp3')
})
