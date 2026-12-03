/**
 * Drives the shared Select (Radix) in jsdom, which lacks the pointer capture
 * and scrolling calls Radix makes when its list opens.
 */
import { screen, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'

Element.prototype.hasPointerCapture ??= () => false
Element.prototype.releasePointerCapture ??= () => {}
Element.prototype.scrollIntoView ??= () => {}

export async function openSelect(user: UserEvent, trigger: HTMLElement) {
  trigger.focus()
  await user.keyboard('{Enter}')
  return within(await screen.findByRole('listbox'))
}

export async function chooseOption(user: UserEvent, trigger: HTMLElement, name: string) {
  const list = await openSelect(user, trigger)
  await user.click(list.getByRole('option', { name }))
}
