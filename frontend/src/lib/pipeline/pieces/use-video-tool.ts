'use client'

/**
 * The run of a local video tool block (Video FX, Video Stitcher): take the
 * clips on the `video` input, POST them with the block's settings to its
 * sidecar route, and put the result on the `video` output. It runs only from
 * Run Pipeline; the runner sets the block's status from how `execute` ends.
 *
 * Cancellation: the request carries the run's signal; after a cancel nothing
 * here writes a status or an output, so the runner's `cancelled` stays.
 * Aborting the request also stops the server's ffmpeg (the route watches for
 * the client leaving).
 */
import { useEffect, useRef, useState } from 'react'
import { abortError } from '@/lib/abort'
import type { BlockComponentProps } from '@/lib/pipeline/registry'
import { readJson } from '@/lib/read-json'
import { toBackendResolvableUrls } from '@/lib/video-ref'

export interface VideoToolOptions {
  /** The sidecar route, e.g. `/api/blocks/video_fx/run`. */
  endpoint: string
  /** The request body for these clips; read at send time, so it has the latest settings. */
  payload: (videos: string[]) => Record<string, unknown>
  /** The output port value from a successful answer, or null when it has none. */
  output: (res: Record<string, unknown>) => string | string[] | null
  /** Status while sending and after success, for N input clips. */
  progress: (n: number) => string
  done: (n: number) => string
  /** The error when the route answers `ok: false` without one. */
  failed: string
}

type Props = Pick<BlockComponentProps, 'inputs' | 'setOutput' | 'registerExecute' | 'setStatusMessage'>

export function useVideoTool(
  { inputs, setOutput, registerExecute, setStatusMessage }: Props,
  options: VideoToolOptions,
) {
  const opts = useRef(options)
  useEffect(() => { opts.current = options })
  const [running, setRunning] = useState(false)
  const [output, setOutputValue] = useState<string | string[] | null>(null)

  useEffect(() => {
    registerExecute(async (fresh, signal) => {
      const o = opts.current
      const videos = toBackendResolvableUrls(fresh.video)
      if (videos.length === 0) throw new Error('Video input is required')
      setRunning(true)
      setStatusMessage(o.progress(videos.length))
      try {
        const res = await readJson(await fetch(o.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(o.payload(videos)),
          signal,
        }))
        if (signal.aborted) throw abortError()
        if (!res.ok) throw new Error(typeof res.error === 'string' && res.error ? res.error : o.failed)
        const value = o.output(res)
        if (!value || value.length === 0) throw new Error('No output returned')
        setOutputValue(value)
        setOutput('video', value)
        setStatusMessage(o.done(videos.length))
      } catch (err) {
        if (signal.aborted) throw abortError()
        setStatusMessage(err instanceof Error ? err.message : String(err))
        throw err
      } finally {
        setRunning(false)
      }
    })
  })

  return { clipCount: toBackendResolvableUrls(inputs.video).length, running, output }
}
