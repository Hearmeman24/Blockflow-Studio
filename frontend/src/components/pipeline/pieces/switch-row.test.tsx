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

  it('shows its children only while on', () => {
    const { rerender } = render(<SwitchRow label="Loop" checked={false} onCheckedChange={() => {}}><p>count</p></SwitchRow>)
    expect(screen.queryByText('count')).toBeNull()
    rerender(<SwitchRow label="Loop" checked onCheckedChange={() => {}}><p>count</p></SwitchRow>)
    expect(screen.getByText('count')).toBeTruthy()
  })
})
