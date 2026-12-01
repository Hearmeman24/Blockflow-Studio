/** The files a workflow takes from the blocks before it, as badges. */
import type { ReferenceBadge } from '@/lib/byok/mentions'
import { upstreamReferences } from '@/lib/byok/references'
import type { RemoteInputKind, RemoteWorkflow } from './types'

type FileKind = Exclude<RemoteInputKind, 'text'>
const LABEL: Record<FileKind, string> = { image: 'Image', video: 'Video', audio: 'Audio' }
const NOT_RUN: Record<FileKind, string> = { image: 'Images', video: 'Videos', audio: 'Audio' }

/**
 * One badge per file that has arrived, numbered within its kind. A source that
 * has not run yet has one badge without a preview: how many files it gives is
 * not known, so only an input of one file has its number and mention.
 */
export function inputBadges(
  workflow: RemoteWorkflow,
  inputs: Record<string, unknown>,
  hasSource: (kind: RemoteInputKind) => boolean,
): ReferenceBadge[] {
  return workflow.inputs.flatMap(({ name, kind, max, mention }): ReferenceBadge[] => {
    if (kind === 'text' || !hasSource(kind)) return []
    const refs = upstreamReferences(inputs, [kind]).slice(0, max)
    if (refs.length === 0 && max > 1) return [{ key: name, kind, label: NOT_RUN[kind], text: '' }]
    return Array.from({ length: Math.max(1, refs.length) }, (_, i) => {
      const thumbnail = refs.at(i)?.local ?? refs.at(i)?.url
      return {
        key: `${name}:${i + 1}`, kind, label: `${LABEL[kind]} ${i + 1}`, text: mention?.replaceAll('{n}', String(i + 1)) ?? '',
        ...(thumbnail && kind !== 'audio' ? { thumbnail } : {}),
      }
    })
  })
}
