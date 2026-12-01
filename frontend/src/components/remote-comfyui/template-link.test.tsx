import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import '@/components/pipeline/custom_blocks/_register'
import { getBlockDef } from '@/lib/pipeline/registry'
import { blockProps } from '@/test-utils/byok-harness'
import { CHECK, NONE, openConnection, remoteBackend, renderRemote, type RemoteBackend } from '@/test-utils/remote-comfyui-harness'

const TEMPLATE = { name: /HearmemanAI MiniMax H3 template/ }
const links = () => screen.queryAllByRole('link', TEMPLATE)
const refreshButton = () => screen.getByRole('button', { name: 'Refresh workflows' })
const renderBlock = () => renderRemote(getBlockDef('remoteComfyui')!.component, blockProps('rc'))

describe('the compatible template link', () => {
  let api: RemoteBackend

  beforeEach(() => {
    sessionStorage.clear()
    api = remoteBackend()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('is next to the address before a pod is connected, and opens in a new tab', async () => {
    api.connection = NONE
    renderBlock()
    await screen.findByLabelText('Pod address')
    const [link] = links()
    expect(links()).toHaveLength(1)
    expect(link).toHaveAttribute('href', 'https://get.runpod.io/minimax-template')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'))
    expect(link).toHaveAccessibleName(/opens in a new tab/)
    expect(screen.getByText(/not just any ComfyUI pod/)).toBeInTheDocument()
  })

  it('is hidden for a pod with workflows, and shows only while its address is being changed', async () => {
    renderBlock()
    await screen.findByLabelText('Workflow')
    expect(links()).toEqual([])
    openConnection()
    expect(links()).toEqual([])
    fireEvent.click(await screen.findByRole('button', { name: 'Change' }))
    expect(links()).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(links()).toEqual([])
  })

  it.each([
    ['nothing chosen', null, 'No labelled workflows on this pod'],
    ['a workflow chosen in the flow', 'i2v', 'BlockFlow found no workflows it can use on this pod.'],
  ])('is in the block when the pod has no workflows, with %s', async (_, chosen, text) => {
    if (chosen) sessionStorage.setItem('block_rc_workflow_id', JSON.stringify(chosen))
    api.workflows = []
    renderBlock()
    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(links()).toHaveLength(1)
    expect(screen.getAllByText(/already running, restart it/)).toHaveLength(1)
  })

  it('is the only warning about a chosen workflow on a pod with none', async () => {
    sessionStorage.setItem('block_rc_workflow_id', JSON.stringify('i2v'))
    api.workflows = []
    api.readiness = { status: 'unavailable', missing: [], message: 'This workflow is not on the connected pod.' }
    renderBlock()
    await waitFor(() => expect(api.count(CHECK)).toBe(1))
    expect(await screen.findByText(/found no workflows it can use/)).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByTestId('remote-readiness')).toBeNull())
    expect(screen.queryByText('This workflow is not on the connected pod.')).toBeNull()
  })

  it.each([
    ['a check that cannot connect', (b: RemoteBackend) => {
      b.readiness = { status: 'cannot_connect', missing: [], message: 'No answer.' }
    }],
    ['a check that fails', (b: RemoteBackend) => { b.checkError = 'No answer.' }],
  ])('gives way to %s, also after the list was read', async (_, fail) => {
    sessionStorage.setItem('block_rc_workflow_id', JSON.stringify('i2v'))
    api.workflows = []
    fail(api)
    renderBlock()
    expect(await screen.findByText('No answer.')).toBeInTheDocument()
    expect(links()).toEqual([])
  })

  it.each([null, 'i2v'])('says nothing about the template while the list is incomplete (chosen: %s)', async (chosen) => {
    if (chosen) sessionStorage.setItem('block_rc_workflow_id', JSON.stringify(chosen))
    api.workflows = []
    api.incomplete = true
    renderBlock()
    expect(await screen.findByText(/Not every workflow on the pod could be read/)).toBeInTheDocument()
    expect(links()).toEqual([])
  })

  it('says nothing about the template when the pod cannot be read', async () => {
    api.listError = 'No.'
    renderBlock()
    expect(await screen.findByText('No.')).toBeInTheDocument()
    expect(links()).toEqual([])
  })

  it.each([null, 'i2v'])('goes away when reading an empty pod again fails (chosen: %s)', async (chosen) => {
    if (chosen) sessionStorage.setItem('block_rc_workflow_id', JSON.stringify(chosen))
    api.workflows = []
    renderBlock()
    await waitFor(() => expect(links()).toHaveLength(1))
    api.listError = 'No.'
    fireEvent.click(refreshButton())
    expect(await screen.findByText('No.')).toBeInTheDocument()
    expect(links()).toEqual([])
  })
})
