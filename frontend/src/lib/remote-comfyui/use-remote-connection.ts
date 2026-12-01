'use client'

import useSWR, { useSWRConfig } from 'swr'
import { useMutation } from '@/lib/mutation'
import { fromSWR } from '@/lib/resource'
import { CONNECTION_URL, clearConnection, fetchConnection, saveConnection } from './api'
import type { RemoteConnection } from './types'

/**
 * `revision` goes up with every save or removal in this page. Two pods can
 * have the same masked label, so it is what tells blocks to read everything
 * from the pod again.
 */
export interface SharedConnection {
  connection: RemoteConnection
  revision: number
}

let revision = 0

/** The connection every Remote ComfyUI block shares, cached by SWR. */
export function useRemoteConnection() {
  const { mutate: mutateCache } = useSWRConfig()
  const { data, error, mutate } = useSWR<SharedConnection, Error>(
    CONNECTION_URL,
    async () => ({ connection: await fetchConnection(), revision }),
    { shouldRetryOnError: false },
  )
  const share = async (write: Promise<RemoteConnection>) => {
    const connection = await write
    revision += 1
    await mutateCache(CONNECTION_URL, { connection, revision }, { revalidate: false })
  }
  return {
    resource: fromSWR({ data, error }),
    retry: () => void mutate(),
    save: useMutation((url: string) => share(saveConnection(url))),
    clear: useMutation(() => share(clearConnection())),
  }
}

export type RemoteConnectionHandle = ReturnType<typeof useRemoteConnection>
