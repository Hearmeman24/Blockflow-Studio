// @vitest-environment node
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import postcss from 'postcss'
import tailwind from '@tailwindcss/postcss'
import { afterEach, describe, expect, it } from 'vitest'

const frontendDir = path.resolve(__dirname, '../..')
const globalsCss = path.join(frontendDir, 'src/app/globals.css')
// The block codegen copies private blocks here; the folder is git-ignored.
const privateDir = path.join(frontendDir, 'src/components/pipeline/custom_blocks/generated_private')
const probe = path.join(privateDir, `__tailwind_probe_${process.pid}.tsx`)

async function compiledCss(): Promise<string> {
  const result = await postcss([tailwind({ base: frontendDir })]).process(readFileSync(globalsCss, 'utf8'), { from: globalsCss })
  return result.css
}

describe('globals.css', () => {
  afterEach(() => rmSync(probe, { force: true }))

  it('generates classes that only a private block uses', async () => {
    mkdirSync(privateDir, { recursive: true })
    // An arbitrary value built at run time: written out here, Tailwind would find it in this file.
    const px = String(3 * 12.5 + 0.25)
    writeFileSync(probe, `export const probe = <div className="${['mt', `[${px}px]`].join('-')}" />\n`)
    expect(await compiledCss()).toContain(`margin-top: ${px}px`)
  }, 60_000)
})
