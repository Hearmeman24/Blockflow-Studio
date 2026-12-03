/**
 * The URL helpers every media reference shares (`image-ref`, `video-ref`,
 * `audio-ref`). A port value may be one ref, a bare string (legacy producers:
 * an /outputs path, an http(s) URL or a blob: URL), or a nested array of them;
 * each helper flattens it and keeps the order. Each kind gets its own set, so
 * an image helper never picks up a video ref.
 */

export interface MediaRefLike {
  /** /outputs/... served by FastAPI, or a transient blob: preview URL. */
  local: string
  /** Remote, externally-fetchable URL, when one exists. */
  url?: string
}

export function isHttpUrl(s: string): boolean {
  return /^https?:\/\//i.test(s)
}

export interface RefUrlHelpers {
  /** URLs an external service can fetch: local-only entries are dropped. */
  toPublicUrls(input: unknown): string[]
  toPublicUrl(input: unknown): string | undefined
  /** For backends that resolve /outputs paths themselves: the local side first, else a public URL. */
  toBackendResolvableUrls(input: unknown): string[]
  /** For showing in this app: the local form, else the public URL. */
  toDisplayUrls(input: unknown): string[]
  toDisplayUrl(input: unknown): string | undefined
}

export function refUrlHelpers<T extends MediaRefLike>(isRef: (v: unknown) => v is T): RefUrlHelpers {
  const normalize = (input: unknown): Array<string | T> => {
    if (input == null) return []
    if (Array.isArray(input)) return input.flatMap(normalize)
    if (isRef(input)) return [input]
    if (typeof input === 'string') {
      const t = input.trim()
      return t ? [t] : []
    }
    return []
  }
  const toPublicUrls = (input: unknown): string[] => normalize(input).flatMap((item) => {
    if (typeof item === 'string') return isHttpUrl(item) ? [item] : []
    if (item.url && isHttpUrl(item.url)) return [item.url]
    return isHttpUrl(item.local) ? [item.local] : []
  })
  const toBackendResolvableUrls = (input: unknown): string[] => normalize(input).flatMap((item) => {
    if (typeof item === 'string') return [item]
    if (item.local) return [item.local]
    return item.url && isHttpUrl(item.url) ? [item.url] : []
  })
  const toDisplayUrls = (input: unknown): string[] => normalize(input)
    .map((item) => (typeof item === 'string' ? item : item.local || item.url || ''))
    .filter((s) => s.length > 0)
  return {
    toPublicUrls,
    toPublicUrl: (input) => toPublicUrls(input)[0],
    toBackendResolvableUrls,
    toDisplayUrls,
    toDisplayUrl: (input) => toDisplayUrls(input)[0],
  }
}

/** A sound reference passed between blocks (`audio` port). */
export interface SoundRef extends MediaRefLike {
  kind: 'audio-ref'
  label?: string
  size_bytes?: number
  duration_s?: number
}

export function isSoundRef(v: unknown): v is SoundRef {
  return !!v && typeof v === 'object' && (v as SoundRef).kind === 'audio-ref'
}

export const audioUrls = refUrlHelpers(isSoundRef)
