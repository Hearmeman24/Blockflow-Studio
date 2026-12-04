/**
 * ReferenceBadges: the chips above a block's prompt. Media badges show the
 * file (or its icon) and insert the ledger's mention; the variable variant
 * shows an in-prompt token ({duration}) with the one fixed variable accent
 * and inserts the token itself.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReferenceBadge } from '@/lib/byok/mentions'
import { ReferenceBadges } from './reference-badges'

const IMAGE: ReferenceBadge = {
  key: 'image:1:a.png', kind: 'image', label: 'Image 1', text: 'Image1', thumbnail: '/outputs/a.png',
}
const VARIABLE: ReferenceBadge = {
  key: 'variable-duration', kind: 'variable', label: 'Duration · 15 s', text: '{duration}',
}

describe('ReferenceBadges', () => {
  it('renders a media badge with its thumbnail and inserts its mention on click', async () => {
    const onInsert = vi.fn()
    const user = userEvent.setup()
    render(<ReferenceBadges badges={[IMAGE]} onInsert={onInsert} />)
    const badge = screen.getByRole('button', { name: 'Insert reference to Image 1' })
    expect(badge).toHaveAttribute('title', 'Image1')
    expect(badge.querySelector('img')).toHaveAttribute('src', '/outputs/a.png')
    await user.click(badge)
    expect(onInsert).toHaveBeenCalledWith('Image1')
  })

  it('a variable badge shows its label, has no thumbnail, and inserts its token', async () => {
    const onInsert = vi.fn()
    const user = userEvent.setup()
    render(<ReferenceBadges badges={[VARIABLE]} onInsert={onInsert} />)
    const badge = screen.getByRole('button', { name: 'Insert {duration} in the prompt' })
    expect(badge).toHaveTextContent('Duration · 15 s')
    expect(badge).toHaveAttribute('title', '{duration}')
    expect(badge.querySelector('img')).toBeNull()
    await user.click(badge)
    expect(onInsert).toHaveBeenCalledWith('{duration}')
  })

  it('without onInsert the badges only show, media and variable alike', () => {
    render(<ReferenceBadges badges={[IMAGE, VARIABLE]} />)
    expect(screen.getByRole('group', { name: 'Inputs' })).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText('Image 1')).toBeInTheDocument()
    expect(screen.getByText('Duration · 15 s')).toBeInTheDocument()
  })

  it('renders nothing without badges', () => {
    const { container } = render(<ReferenceBadges badges={[]} onInsert={() => {}} />)
    expect(container).toBeEmptyDOMElement()
  })
})