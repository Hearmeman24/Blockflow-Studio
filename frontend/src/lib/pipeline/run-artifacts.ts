/**
 * The artifacts a pipeline run is saved as: one per block that generated
 * something, so an image and the video made from it are both listed.
 *
 * Every artifact keeps all the run's blocks, in order, because their indexes
 * line up with the saved flow. Only the media differs: an artifact holds what
 * its own block generated, wherever it was passed on (a viewer), and not what
 * the run's other blocks generated. Several outputs of one block (a batch, an
 * iterator) stay together.
 */
import { readGenerationMeta } from '@/lib/image-ref'
import type { BlockResult } from '@/lib/types'

export interface RunArtifact {
  /** Position in the results of the block that generated it; null for a run saved whole. */
  producer: number | null
  results: BlockResult[]
}

/** Media kinds in the order `findPrimaryArtifact` prefers them. */
const MEDIA_KINDS = ['video', 'image', 'audio']

function jobIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(jobIds)
  const id = readGenerationMeta(value)?.job_id
  return id ? [id] : []
}

/** `value` with only the refs these jobs made; undefined when none is left. */
function keepJobs(value: unknown, jobs: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) {
    const kept = value.map((v) => keepJobs(v, jobs)).filter((v) => v !== undefined)
    return kept.length > 0 ? kept : undefined
  }
  return jobIds(value).some((id) => jobs.has(id)) ? value : undefined
}

interface Producer {
  index: number
  jobs: Set<string>
  /** Rank in MEDIA_KINDS of the best kind it generated. */
  rank: number
}

/** The blocks that generated something, in order. A block that only passes a generation on is not one. */
function findProducers(results: readonly BlockResult[]): Producer[] {
  const seen = new Set<string>()
  const producers: Producer[] = []
  results.forEach((result, index) => {
    const jobs = new Set<string>()
    let rank = MEDIA_KINDS.length
    for (const out of Object.values(result.outputs)) {
      const kindRank = MEDIA_KINDS.indexOf(out.kind)
      if (kindRank < 0) continue
      const own = jobIds(out.value).filter((id) => !seen.has(id))
      if (own.length === 0) continue
      own.forEach((id) => jobs.add(id))
      rank = Math.min(rank, kindRank)
    }
    if (jobs.size === 0) return
    jobs.forEach((id) => seen.add(id))
    producers.push({ index, jobs, rank })
  })
  return producers
}

/**
 * Split a run's results into its artifacts. `finishedThisRun` says whether the
 * block at an index ran in this run: a generation a Continue run carried over
 * was saved by the run that made it. A run with at most one generation block,
 * or that generated nothing itself, is one artifact with the results as given.
 */
export function splitRunResults(results: BlockResult[], finishedThisRun: (index: number) => boolean): RunArtifact[] {
  const producers = findProducers(results)
  const own = producers.filter((p) => finishedThisRun(p.index))
  if (producers.length <= 1 || own.length === 0) return [{ producer: null, results }]
  const last = producers[producers.length - 1]

  return own.map((producer) => ({
    producer: producer.index,
    results: results.map((result, index) => {
      const outputs: BlockResult['outputs'] = {}
      for (const [port, out] of Object.entries(result.outputs)) {
        const rank = MEDIA_KINDS.indexOf(out.kind)
        if (rank < 0) {
          outputs[port] = out
        } else if (jobIds(out.value).length > 0) {
          const value = keepJobs(out.value, producer.jobs)
          if (value !== undefined) outputs[port] = { ...out, value }
        } else if (rank >= producer.rank && (index < producer.index || producer === last)) {
          // Loaded or locally edited media: kept with the generation it can
          // belong to, unless its kind would be shown instead of it.
          outputs[port] = out
        }
      }
      return { ...result, outputs }
    }),
  }))
}
