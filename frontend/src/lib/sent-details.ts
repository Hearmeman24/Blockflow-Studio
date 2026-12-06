/**
 * What a generation sent: the model's name, the prompt as sent (also when a
 * Prompt Writer or another block wrote it), the settings, the LoRAs and the
 * reference files. It travels on every output ref as `meta.sent`, so a saved
 * run keeps it and Artifacts reads nothing else (`runSent` in
 * lib/artifacts/run-media).
 *
 * Every job the backend serves carries it, built from the job's own request
 * (backend/sent_details.py); `jobOutcome` copies it onto the refs. A block
 * that runs jobs of its own puts the same shape on its refs.
 */

export interface SentReference {
  kind: 'image' | 'video' | 'audio'
  /** Display URL: the local copy when there is one. */
  url: string
  label: string
}

export interface SentDetails {
  model: string
  prompt: string
  settings: { label: string; value: string }[]
  loras: { name: string; strength: number | null }[]
  references: SentReference[]
  /** A run that compares outputs (the LoRA A/B block): a badge label and what was compared. */
  test?: { label: string; description: string }
}

/** The stored shape: references keep both their local copy and their URL. */
export interface StoredSent extends Omit<SentDetails, 'references'> {
  references: { kind: SentReference['kind']; local?: string; url?: string }[]
}

const MEDIA_KINDS: readonly string[] = ['image', 'video', 'audio']

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const list = (v: unknown) => (Array.isArray(v) ? v.filter(isRecord) : [])

function fileName(url: string): string {
  return url.split('?')[0].split('/').pop() || url
}

/** A stored `sent` record, ready to show; null when there is none. */
export function readSent(value: unknown): SentDetails | null {
  if (!isRecord(value) || typeof value.model !== 'string') return null
  return {
    model: value.model.trim(),
    prompt: text(value.prompt),
    settings: list(value.settings)
      .filter((s) => text(s.label) && text(s.value))
      .map((s) => ({ label: text(s.label), value: text(s.value) })),
    loras: list(value.loras)
      .filter((l) => text(l.name))
      .map((l) => ({ name: text(l.name), strength: typeof l.strength === 'number' ? l.strength : null })),
    ...(isRecord(value.test) && text(value.test.label) && text(value.test.description)
      ? { test: { label: text(value.test.label), description: text(value.test.description) } } : {}),
    references: list(value.references).flatMap((r) => {
      const url = text(r.local) || text(r.url)
      return typeof r.kind === 'string' && MEDIA_KINDS.includes(r.kind) && url
        ? [{ kind: r.kind as SentReference['kind'], url, label: fileName(url) }]
        : []
    }),
  }
}

/** The settings shown at a glance, by their label. */
const GLANCE = ['Resolution', 'Duration', 'Seed']

/** One short line: "1080p · 10 s · Seed 42 · 2 LoRAs". Empty when there is nothing to say. */
export function sentSummary(sent: SentDetails): string {
  const parts = GLANCE.flatMap((label) => {
    const row = sent.settings.find((s) => s.label === label)
    return row ? [label === 'Seed' ? `Seed ${row.value}` : row.value] : []
  })
  if (sent.loras.length > 0) parts.push(`${sent.loras.length} LoRA${sent.loras.length === 1 ? '' : 's'}`)
  return parts.join(' · ')
}

/** `value` with `sent` put on the meta of every media ref in it (a ref, a list, or an object of either). */
export function withSent<T>(value: T, sent: StoredSent): T {
  const put = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(put)
    if (!isRecord(v)) return v
    if (typeof v.kind === 'string' && v.kind.endsWith('-ref')) return { ...v, meta: { ...(isRecord(v.meta) ? v.meta : {}), sent } }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, put(x)]))
  }
  return put(value) as T
}
