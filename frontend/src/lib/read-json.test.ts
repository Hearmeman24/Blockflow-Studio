import { describe, expect, it } from 'vitest'
import { readJson } from './read-json'

describe('readJson', () => {
  it('parses a JSON body', async () => {
    expect(await readJson(new Response('{"ok":true,"n":1}'))).toEqual({ ok: true, n: 1 })
  })
  it('turns a non-JSON body into a readable failure with an excerpt', async () => {
    expect(await readJson(new Response('Bad Gateway', { status: 502 })))
      .toEqual({ ok: false, error: 'Non-JSON response (502): Bad Gateway' })
  })
  it('names the status when the body is empty', async () => {
    expect(await readJson(new Response('', { status: 504 })))
      .toEqual({ ok: false, error: 'Non-JSON response (504): HTTP 504' })
  })
})
