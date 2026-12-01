'use client'

/**
 * Live updates of single jobs, from one `/api/jobs/events` stream that every
 * block shares: a browser allows only a few open connections to one server.
 * The stream opens with the first subscription and closes with the last.
 * Polling follows the job too, so a missing or broken stream only slows updates.
 */
import { parseJobEvent } from '@/lib/hooks'
import type { JobSnapshot } from '@/lib/types'

interface Subscriber {
  jobId: string
  onJob: (job: JobSnapshot) => void
}

const subscribers = new Set<Subscriber>()
let stream: EventSource | null = null

export function subscribeJob(jobId: string, onJob: (job: JobSnapshot) => void): () => void {
  if (typeof EventSource === 'undefined') return () => {}
  const subscriber = { jobId, onJob }
  subscribers.add(subscriber)
  if (!stream) {
    stream = new EventSource('/api/jobs/events')
    stream.onmessage = (event) => {
      const job = parseJobEvent(event.data)
      if (!job) return
      for (const s of [...subscribers]) if (s.jobId === job.job_id) s.onJob(job)
    }
  }
  return () => {
    subscribers.delete(subscriber)
    if (subscribers.size > 0) return
    stream?.close()
    stream = null
  }
}
