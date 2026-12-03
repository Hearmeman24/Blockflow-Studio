import { describe, expect, it } from 'vitest'
import { plural } from './utils'

describe('plural', () => {
  it('counts with the right word form', () => {
    expect(plural(1, 'clip')).toBe('1 clip')
    expect(plural(0, 'clip')).toBe('0 clips')
    expect(plural(3, 'clip')).toBe('3 clips')
    expect(plural(2, 'entry', 'entries')).toBe('2 entries')
  })
})
