import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { SwitchRow } from './switch-row'

describe('SwitchRow', () => {
  it('toggles through its labelled switch', () => {
    const onChange = vi.fn()
    render(<SwitchRow label="Boomerang" checked={false} onCheckedChange={onChange} />)
    fireEvent.click(screen.getByRole('switch', { name: 'Boomerang' }))
    expect(onChange).toHaveBeenCalledWith(true)
  })

  it('can be disabled, and shows a muted hint under the row', () => {
    const onChange = vi.fn()
    render(
      <SwitchRow label="Duration" checked={false} onCheckedChange={onChange} disabled hint="Seedance 2 has no duration control.">
        <p>count</p>
      </SwitchRow>,
    )
    expect(screen.getByRole('switch', { name: 'Duration' })).toBeDisabled()
    fireEvent.click(screen.getByRole('switch', { name: 'Duration' }))
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByText('Seedance 2 has no duration control.')).toBeInTheDocument()
    // The children stay hidden while off, even with a hint.
    expect(screen.queryByText('count')).toBeNull()
  })

  it('shows its children only while on', () => {
    const { rerender } = render(<SwitchRow label="Loop" checked={false} onCheckedChange={() => {}}><p>count</p></SwitchRow>)
    expect(screen.queryByText('count')).toBeNull()
    rerender(<SwitchRow label="Loop" checked onCheckedChange={() => {}}><p>count</p></SwitchRow>)
    expect(screen.getByText('count')).toBeTruthy()
  })
})
