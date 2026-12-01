/**
 * Copy text to the clipboard; rejects when the browser refuses. Call it
 * directly from a click handler, before any `await`.
 *
 * Browsers only offer `navigator.clipboard` over https:// or on localhost, so
 * it is missing when Studio is opened at http://<address of another computer>.
 * `document.execCommand('copy')` is deprecated, but still works there.
 */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text)
  copySelection(text)
}

function copySelection(text: string): void {
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const field = document.createElement('textarea')
  field.value = text
  field.readOnly = true
  field.setAttribute('aria-hidden', 'true')
  // Not `sr-only`: its `white-space: nowrap` drops repeated spaces from the copied text.
  field.className = 'pointer-events-none fixed top-0 left-0 size-px whitespace-pre opacity-0'
  // An open dialog takes focus back from anything outside it, which would lose the selection.
  const parent = focused?.closest('[role="dialog"]') ?? document.body
  parent.appendChild(field)
  try {
    field.focus({ preventScroll: true })
    field.select()
    if (!document.execCommand('copy')) throw new Error('The browser refused to copy.')
  } finally {
    field.remove()
    focused?.focus({ preventScroll: true })
  }
}
