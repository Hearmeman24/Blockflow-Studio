/**
 * Video FX and Video Stitcher honour the AbortSignal their execute receives:
 * the request is sent with it, and after a cancel nothing writes a status or
 * an output over the runner's `cancelled`. Fetch is mocked at the HTTP
 * boundary and answers only when released.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import '@/components/pipeline/custom_blocks/_register'
import { blockDef as videoFx } from '@/components/pipeline/custom_blocks/generated/video_fx'
import { blockDef as videoStitcher } from '@/components/pipeline/custom_blocks/generated/video_stitcher'
import { blockProps, latestExecute } from '@/test-utils/byok-harness'

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

let held: Array<{ url: string; signal: AbortSignal | null | undefined; release: () => void }>
/** When true, the fake rejects on abort as a real fetch does; when false it ignores the signal. */
let honoursAbort: boolean
let body: unknown

beforeEach(() => {
  sessionStorage.clear()
  held = []
  honoursAbort = true
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const signal = init?.signal
    if (honoursAbort) signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    held.push({ url: String(input), signal, release: () => resolve(json(body)) })
  })))
})
afterEach(() => vi.unstubAllGlobals())

const cases = [
  { name: 'Video FX', def: videoFx, endpoint: '/api/blocks/video_fx/run', ok: { ok: true, videos: ['/outputs/fx.mp4'] } },
  { name: 'Video Stitcher', def: videoStitcher, endpoint: '/api/blocks/video_stitcher/run', ok: { ok: true, local_video_url: '/outputs/st.mp4' } },
] as const

describe.each(cases)('$name cancel', ({ def, endpoint, ok }) => {
  function start() {
    body = ok
    const props = blockProps('vt')
    const Comp = def.component
    render(<Comp {...props} />)
    const controller = new AbortController()
    let run!: Promise<unknown>
    act(() => {
      run = latestExecute(props)({ video: ['/outputs/a.mp4', '/outputs/b.mp4'] }, controller.signal)
    })
    return { props, controller, run: run.then(() => 'resolved', (e) => e) }
  }

  it('sends the request with the signal', async () => {
    const { controller, run } = start()
    await act(async () => { await Promise.resolve() })
    expect(held).toHaveLength(1)
    expect(held[0].url).toContain(endpoint)
    expect(held[0].signal).toBe(controller.signal)
    held[0].release()
    await act(async () => { await run })
  })

  it('a cancel during the request writes no error and no output', async () => {
    const { props, controller, run } = start()
    await act(async () => { await Promise.resolve() })
    props.setExecutionStatus.mockClear()
    props.setStatusMessage.mockClear()
    await act(async () => { controller.abort() })
    const outcome = await run
    expect(outcome).toBeInstanceOf(DOMException)
    expect((outcome as DOMException).name).toBe('AbortError')
    expect(props.setExecutionStatus).not.toHaveBeenCalled()
    expect(props.setStatusMessage).not.toHaveBeenCalled()
    expect(props.setOutput).not.toHaveBeenCalled()
  })

  it('an answer that arrives after a cancel writes no completed status and no output', async () => {
    honoursAbort = false
    const { props, controller, run } = start()
    await act(async () => { await Promise.resolve() })
    props.setExecutionStatus.mockClear()
    props.setStatusMessage.mockClear()
    controller.abort()
    await act(async () => {
      held[0].release()
      await run
    })
    expect(props.setExecutionStatus).not.toHaveBeenCalled()
    expect(props.setOutput).not.toHaveBeenCalled()
    expect(await run).toBeInstanceOf(DOMException)
  })

  it('without a cancel, still completes and emits its output', async () => {
    const { props, run } = start()
    await act(async () => { await Promise.resolve() })
    await act(async () => {
      held[0].release()
      await run
    })
    expect(await run).toBe('resolved')
    // The runner sets the status from how execute ends; the block never does.
    expect(props.setExecutionStatus).not.toHaveBeenCalled()
    expect(props.setOutput).toHaveBeenCalledWith('video', expect.anything())
  })
})

describe.each(cases)('$name inputs', ({ def, ok }) => {
  it('accepts video-ref objects from Video Loader and generation blocks', async () => {
    body = ok
    const props = blockProps('vr')
    const Comp = def.component
    render(<Comp {...props} />)
    let run!: Promise<unknown>
    act(() => {
      run = latestExecute(props)({
        video: [
          { kind: 'video-ref', local: '/outputs/a.mp4', url: 'https://x.test/a.mp4', label: 'a.mp4' },
          { kind: 'video-ref', local: '/outputs/b.mp4' },
        ],
      }, new AbortController().signal)
    })
    await act(async () => { await Promise.resolve() })
    expect(held).toHaveLength(1)
    held[0].release()
    await act(async () => { await run })
    const sent = JSON.parse(String((fetch as unknown as { mock: { calls: [unknown, RequestInit][] } }).mock.calls[0][1].body))
    expect(sent.videos).toEqual(['/outputs/a.mp4', '/outputs/b.mp4'])
  })
})

describe.each(cases)('$name runs only from Run Pipeline', ({ def, ok }) => {
  it('sends nothing when clips arrive on its input, and has no run button of its own', async () => {
    body = ok
    const props = blockProps('auto', { video: ['/outputs/a.mp4'] })
    const Comp = def.component
    const { rerender, queryByRole } = render(<Comp {...props} />)
    rerender(<Comp {...props} inputs={{ video: ['/outputs/a.mp4', '/outputs/b.mp4'] }} />)
    await act(async () => { await Promise.resolve() })
    expect(held).toHaveLength(0)
    expect(queryByRole('button', { name: /re-?run|re-?stitch/i })).toBeNull()
  })
})

describe('Video FX LUT', () => {
  it('names the loaded LUT with its stored path as the tooltip', () => {
    sessionStorage.setItem('block_lut_lut_enabled', 'true')
    sessionStorage.setItem('block_lut_lut_name', JSON.stringify('film.cube'))
    sessionStorage.setItem('block_lut_lut_path', JSON.stringify('/data/fx/_luts/upload_ab.cube'))
    const Comp = videoFx.component
    const { getByText } = render(<Comp {...blockProps('lut')} />)
    expect(getByText('film.cube')).toHaveAttribute('title', '/data/fx/_luts/upload_ab.cube')
  })
})
