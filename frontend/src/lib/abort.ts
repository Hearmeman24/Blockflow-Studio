/**
 * Cancellation helpers shared by blocks and the runner. A cancelled step
 * rejects with an `AbortError` DOMException (what `fetch` throws on abort), so
 * the runner and `isAbortError` treat every cancel the same way.
 */

/** The error a cancelled step rejects with. */
export function abortError(message = 'Cancelled'): DOMException {
  return new DOMException(message, 'AbortError')
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError'
}

/** Waits `ms`, or rejects with an AbortError as soon as `signal` aborts. */
export function abortableSleep(ms: number, signal: AbortSignal, message?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError(message))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(message))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
