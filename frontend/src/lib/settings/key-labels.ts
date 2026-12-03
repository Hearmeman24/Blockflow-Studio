/**
 * How a stored shortcut combo ("ArrowRight", "Shift+A") is shown: a symbol per
 * key, and the name a screen reader says. Display only; combos are matched by
 * `matchCombo` in `lib/pipeline/keymap.ts`.
 */
export type KeyLabel = { symbol: string; name: string }

const LABELS: Record<string, KeyLabel> = {
  ArrowRight: { symbol: '→', name: 'Right arrow' },
  ArrowLeft: { symbol: '←', name: 'Left arrow' },
  ArrowUp: { symbol: '↑', name: 'Up arrow' },
  ArrowDown: { symbol: '↓', name: 'Down arrow' },
  Escape: { symbol: 'Esc', name: 'Escape' },
}

export function comboKeys(combo: string): KeyLabel[] {
  return combo.split('+').map((key) => LABELS[key] ?? { symbol: key, name: key })
}
