import { afterEach, describe, expect, it, vi } from 'vitest'
import { abortError, abortableSleep, isAbortError } from './abort'

afterEach(() => vi.useRealTimers())

describe('abort helpers', () => {
  it('abortError is an AbortError DOMException with the given message', () => {
    const err = abortError('Run cancelled')
    expect(err).toBeInstanceOf(DOMException)
    expect(err.name).toBe('AbortError')
    expect(err.message).toBe('Run cancelled')
    expect(abortError().message).toBe('Cancelled')
  })

  it('isAbortError recognises only AbortErrors', () => {
    expect(isAbortError(abortError())).toBe(true)
    expect(isAbortError(new DOMException('x', 'NetworkError'))).toBe(false)
    expect(isAbortError(new Error('x'))).toBe(false)
    expect(isAbortError(null)).toBe(false)
  })

  it('abortableSleep resolves after the delay', async () => {
    vi.useFakeTimers()
    const done = abortableSleep(1000, new AbortController().signal)
    vi.advanceTimersByTime(1000)
    await expect(done).resolves.toBeUndefined()
  })

  it('abortableSleep rejects at once when the signal is already aborted', async () => {
    const c = new AbortController()
    c.abort()
    await expect(abortableSleep(1000, c.signal)).rejects.toSatisfy(isAbortError)
  })

  it('abortableSleep rejects when aborted while waiting, and clears its timer', async () => {
    vi.useFakeTimers()
    const c = new AbortController()
    const done = abortableSleep(1000, c.signal, 'Poll cancelled')
    c.abort()
    await expect(done).rejects.toMatchObject({ name: 'AbortError', message: 'Poll cancelled' })
    expect(vi.getTimerCount()).toBe(0)
  })
})
