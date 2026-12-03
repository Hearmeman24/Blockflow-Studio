/**
 * Polymorphic video reference passed between pipeline blocks.
 *
 * Mirrors `image-ref.ts`. Video Loader emits objects carrying *both* a
 * local /outputs path and a public tmpfiles URL so downstream consumers
 * can pick whichever form they need (HTTP-fetchable for remote providers,
 * local bytes for in-app preview, etc.) without forcing the user to
 * pre-decide.
 *
 * Legacy producers may still emit bare strings (a /outputs path, an
 * http(s) URL, or a blob: URL). Every helper here accepts bare strings as
 * a back-compat input.
 */

import type { GenerationMeta } from './image-ref'
import { isHttpUrl, refUrlHelpers } from './media-ref'

export type VideoRef = {
  kind: 'video-ref'
  /** /outputs/... served by FastAPI, or a transient blob: preview URL. */
  local: string
  /** Remote, externally-fetchable URL, when one exists. Loaders keep files
   *  local; the generation service uploads `local` to the provider at run time. */
  url?: string
  /** Optional metadata from the loader, used to check ledger limits upstream. */
  /** File name shown to the user. */
  label?: string
  size_bytes?: number
  width?: number
  height?: number
  duration_s?: number
  /** Set on outputs of a generation block: which job made it and what it cost. */
  meta?: GenerationMeta
}

export function isVideoRef(v: unknown): v is VideoRef {
  return !!v && typeof v === 'object' && (v as VideoRef).kind === 'video-ref'
}

export { isHttpUrl }

const urls = refUrlHelpers(isVideoRef)
export const { toPublicUrls, toPublicUrl, toBackendResolvableUrls, toDisplayUrls, toDisplayUrl } = urls
