import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jobSnapshot } from '@/test-utils/byok-harness'
import { subscribeJob } from './job-events'

class FakeEventSource {
  static instances: FakeEventSource[] = []
  onmessage: ((event: { data: string }) => void) | null = null
  closed = false
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this)
  }
  close() {
    this.closed = true
  }
  emit(data: unknown) {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) })
  }
}

describe('subscribeJob', () => {
  beforeEach(() => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('shares one stream between jobs, gives each its own updates, and closes with the last', () => {
    const a = vi.fn()
    const b = vi.fn()
    const stopA = subscribeJob('a', a)
    const stopB = subscribeJob('b', b)
    expect(FakeEventSource.instances.map((s) => s.url)).toEqual(['/api/jobs/events'])
    const [stream] = FakeEventSource.instances
    stream.emit({ type: 'job', job: jobSnapshot({ job_id: 'a' }) })
    stream.emit('not json')
    stream.emit({ type: 'job', job: jobSnapshot({ job_id: 'other' }) })
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).not.toHaveBeenCalled()
    stopA()
    stopA()
    expect(stream.closed).toBe(false)
    stopB()
    expect(stream.closed).toBe(true)
    subscribeJob('a', a)()
    expect(FakeEventSource.instances.map((s) => s.closed)).toEqual([true, true])
  })

  it('does nothing where there is no EventSource; polling still follows the job', () => {
    vi.stubGlobal('EventSource', undefined)
    expect(() => subscribeJob('a', vi.fn())()).not.toThrow()
  })
})
