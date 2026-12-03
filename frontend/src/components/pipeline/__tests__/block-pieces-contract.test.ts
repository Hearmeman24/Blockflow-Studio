/**
 * Blocks are built from shared pieces, not hand-written copies of them
 * (`lib/pipeline/pieces/`, `components/pipeline/pieces/`). These checks fail
 * when a block re-implements one:
 *
 * - a block that takes a prompt from a text input saves it the shared way
 *   (`useUpstreamPrompt`: `prompt` and `use_upstream_prompt` in configKeys);
 * - block code contains no copy of a piece's logic (the upstream switch, the
 *   missing-output check, static prompt detection), and no block borrows a
 *   hook from another block's file;
 * - a block folder uses the shared atoms: no raw pixel text sizes, raw
 *   buttons, local AbortError factories or hand-rolled drop zones.
 *
 * Static on purpose: cheap, and it covers private blocks when they are on disk.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import '@/components/pipeline/custom_blocks/_register'
import { UPSTREAM_PROMPT_CONFIG_KEYS } from '@/lib/pipeline/pieces/use-upstream-prompt'
import { PORT_TEXT, canonicalizePortKind, listBlockDefs, type BlockDef } from '@/lib/pipeline/registry'

const FRONTEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const REPO = path.dirname(FRONTEND)

/** A piece's logic, and the piece a block uses instead. */
export const COPY_SIGNATURES: ReadonlyArray<{ pattern: RegExp; use: string }> = [
  { pattern: /\bnextUpstreamChoice\(|\binitialSeenSource\(/, use: 'useUpstreamPrompt' },
  { pattern: /hasUpstreamProducer\??\.?\(\s*['"](text|prompt)['"]/, use: 'useUpstreamPrompt' },
  { pattern: /\bgetDownstreamConsumers\(/, use: 'useMissingOutputWarning' },
  // A hook one block borrows from another belongs in the pieces instead.
  { pattern: /import\s*\{[^}]*\buse[A-Z]\w*[^}]*\}\s*from\s*['"][^'"]*custom_blocks\/generated/, use: 'a shared piece, not another block\'s hook' },
]

/** What a block folder writes by hand instead of using a shared atom. */
export const BLOCK_ATOM_SIGNATURES: ReadonlyArray<{ pattern: RegExp; use: string }> = [
  { pattern: /text-\[\d+(\.\d+)?px\]/, use: 'text-2xs / text-3xs / text-4xs' },
  { pattern: /<button[\s>]/, use: 'Button' },
  { pattern: /new DOMException\(/, use: 'abortError from @/lib/abort' },
  { pattern: /onDragEnter=/, use: 'DropTarget' },
]

/** The copies found in one file's source, as "pattern → piece" lines. */
export function findCopies(source: string, signatures = COPY_SIGNATURES): string[] {
  return signatures.filter(({ pattern }) => pattern.test(source)).map(({ pattern, use }) => `${pattern.source} → use ${use}`)
}

function sourceFiles(dir: string): string[] {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return [] // private_blocks/ is optional
  }
  return entries.flatMap((name) => {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) return name === '__tests__' || name === 'pieces' ? [] : sourceFiles(full)
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : []
  })
}

const notGenerated = (file: string) => !file.includes(`${path.sep}custom_blocks${path.sep}generated`)
/** The block folders. */
const BLOCK_FOLDERS = [path.join(REPO, 'custom_blocks'), path.join(REPO, 'private_blocks')].flatMap(sourceFiles)
/** Block code: the block folders and the components they are built from. */
const BLOCK_CODE = [...BLOCK_FOLDERS, ...sourceFiles(path.join(FRONTEND, 'src/components'))].filter(notGenerated)

/** A text input the block passes on unchanged (a forward, or a text output of the same name). */
function passesThrough(def: BlockDef, input: string): boolean {
  return Boolean(def.forwards?.some((f) => f.fromInput === input))
    || def.outputs.some((o) => o.name === input && canonicalizePortKind(o.kind) === PORT_TEXT)
}

describe('block pieces contract', () => {
  it('the copy check catches each copy signature', () => {
    expect(findCopies('setUse((c) => nextUpstreamChoice(c, had, has))')).toHaveLength(1)
    expect(findCopies("const wired = hasUpstreamProducer?.('prompt')")).toHaveLength(1)
    expect(findCopies('pipeline.getDownstreamConsumers(blockId, PORT_VIDEO)')).toHaveLength(1)
    expect(findCopies("import { runJob, useWarning } from '@/components/pipeline/custom_blocks/generated_private/other'")).toHaveLength(1)
    // A plain function from another block is not a piece's logic.
    expect(findCopies("import { runJob } from '@/components/pipeline/custom_blocks/generated_private/other'")).toEqual([])
    expect(findCopies("const prompt = useUpstreamPrompt(props)\nhasUpstreamProducer?.('image')")).toEqual([])
  })

  it('block code has no copy of a shared piece', () => {
    expect(BLOCK_CODE.length).toBeGreaterThan(20)
    const found = BLOCK_CODE.flatMap((file) =>
      findCopies(readFileSync(file, 'utf8')).map((copy) => `${path.relative(REPO, file)}: ${copy}`))
    expect(found).toEqual([])
  })

  it('the atom check catches each hand-written atom', () => {
    const atoms = (src: string) => findCopies(src, BLOCK_ATOM_SIGNATURES)
    expect(atoms('<p className="text-[10px]">')).toHaveLength(1)
    expect(atoms('<button type="button">')).toHaveLength(1)
    expect(atoms("throw new DOMException('x', 'AbortError')")).toHaveLength(1)
    expect(atoms('<div onDragEnter={enter}>')).toHaveLength(1)
    expect(atoms('<Button className="text-3xs">')).toEqual([])
  })

  it('block folders use the shared atoms', () => {
    expect(BLOCK_FOLDERS.length).toBeGreaterThan(10)
    const found = BLOCK_FOLDERS.flatMap((file) =>
      findCopies(readFileSync(file, 'utf8'), BLOCK_ATOM_SIGNATURES).map((copy) => `${path.relative(REPO, file)}: ${copy}`))
    expect(found).toEqual([])
  })

  it('a block that takes a prompt from a text input saves it through the shared piece', () => {
    const offenders = listBlockDefs().flatMap((def) =>
      def.inputs
        .filter((input) => canonicalizePortKind(input.kind) === PORT_TEXT && !passesThrough(def, input.name))
        .filter(() => !UPSTREAM_PROMPT_CONFIG_KEYS.every((key) => def.configKeys?.includes(key)))
        .map((input) => `${def.type}.${input.name}`))
    expect(offenders).toEqual([])
  })
})
