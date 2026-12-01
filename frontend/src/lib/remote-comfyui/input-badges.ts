/** The files a workflow takes from the blocks before it, as badges. */
import type { ReferenceBadge } from '@/lib/byok/mentions'
import { upstreamReferences } from '@/lib/byok/references'
import type { RemoteInputKind, RemoteWorkflow } from './types'

const LABEL: Record<Exclude<RemoteInputKind, 'text'>, string> = { image: 'Image 1', video: 'Video 1', audio: 'Audio 1' }

/**
 * One badge per file input that a block before this one gives, also before it
 * has run (then without a preview). A workflow takes one file of each kind.
 */
export function inputBadges(
  workflow: RemoteWorkflow,
  inputs: Record<string, unknown>,
  hasSource: (kind: RemoteInputKind) => boolean,
): ReferenceBadge[] {
  return workflow.inputs.flatMap(({ name, kind, mention }) => {
    if (kind === 'text' || !hasSource(kind)) return []
    const ref = upstreamReferences(inputs, [kind]).at(0)
    const thumbnail = ref?.local ?? ref?.url
    return [{
      key: name, kind, label: LABEL[kind], text: mention ?? '',
      ...(thumbnail && kind !== 'audio' ? { thumbnail } : {}),
    }]
  })
}
