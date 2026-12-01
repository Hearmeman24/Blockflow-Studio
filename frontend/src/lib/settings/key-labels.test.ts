import { describe, expect, test } from 'vitest'

import { comboKeys } from './key-labels'

describe('comboKeys', () => {
  test.each([
    ['ArrowRight', [{ symbol: '→', name: 'Right arrow' }]],
    ['ArrowLeft', [{ symbol: '←', name: 'Left arrow' }]],
    ['ArrowUp', [{ symbol: '↑', name: 'Up arrow' }]],
    ['ArrowDown', [{ symbol: '↓', name: 'Down arrow' }]],
    ['Escape', [{ symbol: 'Esc', name: 'Escape' }]],
    ['Shift+A', [{ symbol: 'Shift', name: 'Shift' }, { symbol: 'A', name: 'A' }]],
    ['F2', [{ symbol: 'F2', name: 'F2' }]],
  ])('%s', (combo, keys) => {
    expect(comboKeys(combo)).toEqual(keys)
  })
})
