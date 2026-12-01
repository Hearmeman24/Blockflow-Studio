import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyText } from './clipboard'

/** Over http:// on an IP address (not localhost) the browser has no `navigator.clipboard`. */
function setClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value })
}

let copied: { text: string; inDialog: boolean } | null
let fieldClasses: string[]
const execCommand = vi.fn()

beforeEach(() => {
  copied = null
  execCommand.mockReset().mockImplementation(() => {
    const el = document.activeElement
    if (!(el instanceof HTMLTextAreaElement)) return false
    fieldClasses = [...el.classList]
    copied = { text: el.value.slice(el.selectionStart, el.selectionEnd), inDialog: el.closest('[role="dialog"]') !== null }
    return true
  })
  Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand })
})

afterEach(() => {
  document.body.innerHTML = ''
  setClipboard(undefined)
  Reflect.deleteProperty(document, 'execCommand')
})

describe('copyText', () => {
  it('uses the clipboard API when the browser has it', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    setClipboard({ writeText })
    await copyText('a red fox')
    expect(writeText).toHaveBeenCalledWith('a red fox')
    expect(execCommand).not.toHaveBeenCalled()
  })

  it('reports a refusal from the clipboard API', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('denied')) })
    await expect(copyText('x')).rejects.toThrow('denied')
  })

  it('copies the exact text without the clipboard API, then cleans up and restores focus', async () => {
    setClipboard(undefined)
    document.body.innerHTML = '<button>Copy</button>'
    const button = document.querySelector('button')!
    button.focus()
    const text = 'a red fox\n  in snow ✓ "quoted" <b>'
    await copyText(text)
    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(copied).toEqual({ text, inDialog: false })
    expect(document.querySelector('textarea')).toBeNull()
    expect(document.activeElement).toBe(button)
  })

  it('keeps spaces: the hidden field must not collapse white space', async () => {
    setClipboard(undefined)
    await copyText('a\n  b')
    expect(fieldClasses).toContain('whitespace-pre')
    expect(fieldClasses).not.toContain('sr-only')
  })

  it('copies from inside an open dialog, which would take focus back from outside it', async () => {
    setClipboard(undefined)
    document.body.innerHTML = '<div role="dialog"><button>Copy</button></div>'
    document.querySelector('button')!.focus()
    await copyText('from the viewer')
    expect(copied).toEqual({ text: 'from the viewer', inDialog: true })
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('starts the fallback at once, while the click still allows copying', () => {
    setClipboard(undefined)
    void copyText('now')
    expect(copied?.text).toBe('now')
  })

  it.each([
    ['refuses', () => false],
    ['throws', () => { throw new Error('blocked') }],
  ])('rejects and cleans up when the fallback %s', async (_, outcome) => {
    setClipboard(undefined)
    execCommand.mockImplementation(outcome)
    await expect(copyText('x')).rejects.toThrow()
    expect(document.querySelector('textarea')).toBeNull()
  })
})
