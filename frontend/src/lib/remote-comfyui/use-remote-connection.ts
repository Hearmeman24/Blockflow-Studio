'use client'

import { useCallback } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { useMutation } from '@/lib/mutation'
import { fromSWR } from '@/lib/resource'
import { CONNECTION_URL, clearConnection, fetchConnection, saveConnection } from './api'
import type { RemoteConnection } from './types'

/**
 * The connection every Remote ComfyUI block shares, cached by SWR, which reads
 * it again when the page gets focus. Another page or device can change it:
 * its `key` says whether it is still the same pod (two pods can have the same
 * label).
 */
export function useRemoteConnection() {
  const { mutate: mutateCache } = useSWRConfig()
  const { data, error, mutate } = useSWR<RemoteConnection, Error>(CONNECTION_URL, fetchConnection, {
    shouldRetryOnError: false,
  })
  const share = async (write: Promise<RemoteConnection>) => {
    await mutateCache(CONNECTION_URL, await write, { revalidate: false })
  }
  /** Read it again now. Never rejects: a failure keeps what is known. */
  const reread = useCallback(async () => {
    try {
      await mutate()
    } catch {
      // The connection on screen stays.
    }
  }, [mutate])
  return {
    resource: fromSWR({ data, error }),
    reread,
    save: useMutation((url: string) => share(saveConnection(url))),
    clear: useMutation(() => share(clearConnection())),
  }
}

export type RemoteConnectionHandle = ReturnType<typeof useRemoteConnection>
