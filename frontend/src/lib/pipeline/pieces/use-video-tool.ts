'use client'

/**
 * The run of a local video tool block (Video FX, Video Stitcher): take the
 * clips on the `video` input, POST them with the block's settings to its
 * sidecar route, and put the result on the `video` output.
 *
 * Cancellation: the request carries the run's signal; after a cancel nothing
 * here writes a status or an output, so the runner's `cancelled` stays.
 * Aborting the request also stops the server's ffmpeg (the route watches for
 * the client leaving).
 *
 * The block also runs by itself when new clips arrive (a block added after its
 * producer finished) and offers `rerun` for its last clips.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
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

type Props = Pick<BlockComponentProps, 'inputs' | 'setOutput' | 'registerExecute' | 'setStatusMessage' | 'setExecutionStatus'>

export function useVideoTool(
  { inputs, setOutput, registerExecute, setStatusMessage, setExecutionStatus }: Props,
  options: VideoToolOptions,
) {
  const opts = useRef(options)
  // Before the effects below, so a run they start sends the latest settings.
  useEffect(() => { opts.current = options })
  const [clips, setClips] = useState<string[]>([])
  const [running, setRunning] = useState(false)
  const [output, setOutputValue] = useState<string | string[] | null>(null)
  const processedKey = useRef('')

  const run = useCallback(async (videos: string[], signal?: AbortSignal) => {
    const o = opts.current
    if (videos.length === 0) throw new Error('Video input is required')
    processedKey.current = videos.join('\n')
    setClips(videos)
    setRunning(true)
    setExecutionStatus?.('running')
    setStatusMessage(o.progress(videos.length))
    try {
      const res = await readJson(await fetch(o.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(o.payload(videos)),
        signal,
      }))
      if (signal?.aborted) throw abortError()
      if (!res.ok) throw new Error(typeof res.error === 'string' && res.error ? res.error : o.failed)
      const value = o.output(res)
      if (!value || value.length === 0) throw new Error('No output returned')
      setOutputValue(value)
      setOutput('video', value)
      setStatusMessage(o.done(videos.length))
      setExecutionStatus?.('completed')
    } catch (err) {
      if (signal?.aborted) throw abortError()
      const msg = err instanceof Error ? err.message : String(err)
      setStatusMessage(msg)
      setExecutionStatus?.('error', msg)
      throw err
    } finally {
      setRunning(false)
    }
  }, [setOutput, setStatusMessage, setExecutionStatus])

  useEffect(() => {
    registerExecute((fresh, signal) => run(toBackendResolvableUrls(fresh.video), signal))
  })

  // Runs by itself when new clips arrive (e.g. the block was added after its producer finished).
  const incoming = toBackendResolvableUrls(inputs.video)
  const incomingKey = incoming.join('\n')
  useEffect(() => {
    if (!incomingKey || incomingKey === processedKey.current || running) return
    run(incomingKey.split('\n')).catch(() => { /* status already set */ })
  }, [incomingKey, running, run])

  const rerun = useCallback(() => {
    const videos = clips.length > 0 ? clips : incoming
    if (videos.length === 0) return
    run(videos).catch(() => { /* status already set */ })
  }, [clips, incoming, run])

  return { clipCount: clips.length, running, output, rerun }
}
