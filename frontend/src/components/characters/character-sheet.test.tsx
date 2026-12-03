import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SWRConfig } from 'swr'
import * as api from '@/lib/characters/api'
import type { Character, SheetPrompt } from '@/lib/characters/types'
import type { JobSnapshot } from '@/lib/types'
import type { GenerationRequest } from '@/lib/byok/types'
import { character, installServer, media, mia } from './__tests__/harness'
import { CharacterSheet, type SheetActions } from './character-sheet'
import { dropSheetRun } from '@/lib/characters/sheet-runs'

vi.mock('@/lib/characters/api')
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const mocks = vi.hoisted(() => ({
  runGeneration: vi.fn(),
  resumeGeneration: vi.fn(),
  cancelResumedGeneration: vi.fn(),
  abortPoll: vi.fn(),
}))
const { runGeneration, resumeGeneration, cancelResumedGeneration, abortPoll } = mocks

vi.mock('@/lib/pipeline/job-poller', async (original) => ({
  ...(await original<typeof import('@/lib/pipeline/job-poller')>()),
  abortPoll: (blockId: string) => mocks.abortPoll(blockId),
}))

vi.mock('@/lib/byok/run-generation', async (original) => ({
  ...(await original<typeof import('@/lib/byok/run-generation')>()),
  runGeneration: (options: unknown) => mocks.runGeneration(options),
  resumeGeneration: (options: unknown) => mocks.resumeGeneration(options),
  cancelResumedGeneration: (...args: unknown[]) => mocks.cancelResumedGeneration(...args),
}))

/** The modal has its own tests; here it is only the thing that hands back a request. */
vi.mock('./sheet-modal', () => ({
  SheetModal: ({
    prompt,
    busy,
    character: who,
    onGenerate,
  }: {
    prompt: SheetPrompt
    busy: boolean
    character: Character
    onGenerate: (request: GenerationRequest) => void
  }) => (
    <div data-testid="sheet-modal" data-busy={String(busy)} data-character={who.name}>
      <span>{prompt.prompt}</span>
      <button
        type="button"
        onClick={() =>
          onGenerate({
            provider: 'kie',
            model: 'seedream-5.5',
            mode: 'image_to_image',
            params: { prompt: prompt.prompt, aspect_ratio: '3:4', settings: {} },
            references: [{ kind: 'image', local: `/outputs/characters/${who.id}/face.png` }],
          } satisfies GenerationRequest)
        }
      >
        send
      </button>
    </div>
  ),
}))

const PROMPT: SheetPrompt = { prompt: 'Make the sheet.', default: 'Make the sheet.', saved: null, max_references: 5 }

function job(over: Partial<JobSnapshot>): JobSnapshot {
  return {
    job_id: 'job-1', source: 'character_sheet', provider: 'kie', model: 'seedream-5.5', mode: 'image_to_image',
    status: 'QUEUED', remote_job_id: null, remote_status: null, progress: null, message: null, error: null,
    outputs: [], request: {}, created_at: 0, updated_at: 0, completed_at: null, cancel_requested: false, ...over,
  }
}

const DONE = job({ status: 'COMPLETED', outputs: [{ kind: 'image', url: 'https://cdn/sheet.png', local_url: '/outputs/jobs/job-1/sheet.png' }] })
const FAILED = job({ status: 'FAILED', error: { kind: 'provider', message: 'The provider refused the image.' } })

/** The sheet box asks for two actions and nothing else (see `SheetActions`). */
const sheetActions: SheetActions = {
  update: (id, patch) => api.updateCharacter(id, patch),
  uploadMedia: (id, file, kind, meta) => api.uploadCharacterMedia(id, file, kind, meta),
}

const box = (sheet: Character) => (
  <SWRConfig value={{ provider: () => new Map() }}>
    <CharacterSheet character={sheet} actions={sheetActions} />
  </SWRConfig>
)

/** Another character to switch to: the page shows one character's box at a time. */
const nina = () => character('c9', { name: 'Nina', media: [media('n1', 'image', 0, 'nina.png', 'c9')], default_face_id: 'n1' })

function shown(sheet: Character) {
  return render(box(sheet))
}

/** Opens the modal the test stands in for and hands back its request. */
async function startGeneration() {
  fireEvent.click(await screen.findByRole('button', { name: 'Generate sheet' }))
  fireEvent.click(screen.getByRole('button', { name: 'send' }))
}

function withSheet(): Character {
  const sheet = media('sh1', 'image', 2, 'sheet-seedream.png', 'c1')
  return { ...mia(), media: [...mia().media, sheet], sheet_id: 'sh1' }
}

beforeEach(() => {
  vi.clearAllMocks()
  // Runs live outside the component (sheet-runs.ts), so each test starts clean.
  dropSheetRun('c1')
  dropSheetRun('c9')
  installServer([mia(), withSheet()])
  vi.mocked(api.getSheetPrompt).mockResolvedValue(PROMPT)
  vi.mocked(api.saveSheetPrompt).mockResolvedValue(undefined)
  resumeGeneration.mockReturnValue(null)
  runGeneration.mockResolvedValue(DONE)
  vi.stubGlobal('fetch', vi.fn(async () => new Response('fake png bytes', { headers: { 'content-type': 'image/png' } })))
})

describe('the sheet box in the References tab', () => {
  it('is empty with one action when the character has no sheet', async () => {
    shown(mia())
    expect(screen.getByRole('region', { name: 'Character sheet' })).toBeTruthy()
    expect(screen.queryByTestId('sheet-generating')).toBeNull()
    expect(screen.queryByAltText('Mia reference sheet')).toBeNull()
    // The prompt comes from the backend: the button waits for it.
    expect(screen.getByRole('button', { name: /Loading the sheet prompt/ })).toBeDisabled()
    fireEvent.click(await screen.findByRole('button', { name: 'Generate sheet' }))
    expect(screen.getByTestId('sheet-modal')).toHaveAttribute('data-character', 'Mia')
    expect(screen.getByText('Make the sheet.')).toBeTruthy()
  })

  it('waits for the prompt before the modal can open, and recovers from a failure to read it', async () => {
    let release: (value: SheetPrompt) => void = () => undefined
    vi.mocked(api.getSheetPrompt).mockReturnValue(new Promise((resolve) => { release = resolve }))
    shown(mia())
    const button = screen.getByRole('button', { name: /Loading the sheet prompt/ })
    expect(button).toBeDisabled()
    release(PROMPT)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Generate sheet' })).not.toBeDisabled())

    vi.mocked(api.getSheetPrompt).mockRejectedValue(new Error('backend down'))
    render(<SWRConfig value={{ provider: () => new Map() }}><CharacterSheet character={mia()} actions={sheetActions} /></SWRConfig>)
    expect(await screen.findByText(/The sheet prompt could not be loaded/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('will not start without an image to build from', async () => {
    const videoOnly = character('c9', { media: [media('v1', 'video', 0, 'walk.mp4', 'c9')], default_face_id: null })
    installServer([videoOnly])
    shown(videoOnly)
    const button = await screen.findByRole('button', { name: /Add an image reference first/ })
    expect(button).toBeDisabled()
    expect(screen.queryByTestId('sheet-modal')).toBeNull()
  })

  it('shows the sheet the character points at, and can stop treating it as the sheet', async () => {
    shown(withSheet())
    expect(await screen.findByAltText('Mia reference sheet')).toHaveAttribute('src', '/outputs/characters/c1/sh1.png')
    expect(screen.queryByRole('button', { name: 'Generate sheet' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Replace sheet/ }))
    expect(screen.getByTestId('sheet-modal')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Keep as image/ }))
    await waitFor(() => expect(api.updateCharacter).toHaveBeenCalledWith('c1', { sheet_id: null }))
  })
})

describe('making the sheet', () => {
  async function generateAnd(sheet: Character) {
    shown(sheet)
    fireEvent.click(await screen.findByRole('button', { name: sheet.sheet_id ? /Replace sheet/ : 'Generate sheet' }))
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
  }

  it('runs the modal request through the shared runner, as a sheet job', async () => {
    await generateAnd(mia())
    await waitFor(() => expect(runGeneration).toHaveBeenCalledTimes(1))
    const [options] = runGeneration.mock.calls[0] as [{ blockId: string; source: string; label?: string; characterId?: string; request: GenerationRequest }]
    expect(options.source).toBe('character_sheet')
    expect(options.blockId).toBe('character_sheet_c1')
    // The run the backend records for the job is named for the character and linked to it.
    expect(options.label).toBe('Sheet · Mia')
    expect(options.characterId).toBe('c1')
    expect(options.request.params.prompt).toBe('Make the sheet.')
  })

  it('shows a generating preview while it runs, and stops with Stop', async () => {
    let finish: (job: JobSnapshot) => void = () => undefined
    runGeneration.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    await generateAnd(mia())
    expect(screen.getByTestId('sheet-generating')).toBeTruthy()
    expect(screen.getByText('Generating the sheet')).toBeTruthy()
    expect(screen.queryByAltText('Mia reference sheet')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    finish(DONE)
    await waitFor(() => expect(screen.queryByTestId('sheet-generating')).toBeNull())
  })

  it('stores the finished image on the character and marks it as the sheet', async () => {
    await generateAnd(mia())
    await waitFor(() => expect(api.updateCharacter).toHaveBeenCalledWith('c1', { sheet_id: expect.stringMatching(/^up\d+$/) }))
    const uploaded = vi.mocked(api.uploadCharacterMedia).mock.calls[0]
    expect(uploaded[0]).toBe('c1')
    expect(uploaded[2]).toBe('image')
    expect((uploaded[1] as File).name).toBe('sheet-seedream-5.5.png')
    expect(vi.mocked(fetch)).toHaveBeenCalledWith('/outputs/jobs/job-1/sheet.png')
  })

  it('keeps the image it already added when only the marking failed, and marks it on Retry without uploading again', async () => {
    vi.mocked(api.updateCharacter).mockRejectedValueOnce(new Error('the settings database was busy'))
    await generateAnd(mia())
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be marked as the sheet')
    expect(runGeneration).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Mark it as the sheet' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Mark it as the sheet' }))
    await waitFor(() => expect(api.updateCharacter).toHaveBeenCalledTimes(2))
    // The image is already in the character's images: marking it is all Retry does.
    expect(vi.mocked(api.uploadCharacterMedia)).toHaveBeenCalledTimes(1)
    // ...and it marks the same image the failed attempt had already added.
    const [first, second] = vi.mocked(api.updateCharacter).mock.calls
    expect(first[1]!.sheet_id).toMatch(/^up\d+$/)
    expect(second[0]).toBe('c1')
    expect(second[1]).toEqual({ sheet_id: first[1]!.sheet_id })
  })

  it('says so when the job made nothing it can use', async () => {
    runGeneration.mockResolvedValue(job({ status: 'COMPLETED', outputs: [] }))
    await generateAnd(mia())
    expect(await screen.findByRole('alert')).toHaveTextContent('The job finished without an image.')
    expect(api.updateCharacter).not.toHaveBeenCalled()
  })

  it('reports the job’s own failure and sends it again on Try again', async () => {
    runGeneration.mockResolvedValue(FAILED)
    await generateAnd(mia())
    expect(await screen.findByRole('alert')).toHaveTextContent('The provider refused the image.')
    expect(screen.queryByTestId('sheet-generating')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(runGeneration).toHaveBeenCalledTimes(2))
    const second = runGeneration.mock.calls[1] as [{ source: string }]
    expect(second[0].source).toBe('character_sheet')
  })

  it('keeps a finished image when only the save failed, and Retry saves it without paying again', async () => {
    vi.mocked(api.uploadCharacterMedia).mockRejectedValueOnce(new Error('disk full'))
    await generateAnd(mia())
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be saved: disk full')
    expect(runGeneration).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Save it again' }))
    await waitFor(() => expect(api.uploadCharacterMedia).toHaveBeenCalledTimes(2))
    expect(runGeneration).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(api.updateCharacter).toHaveBeenCalledWith('c1', { sheet_id: expect.any(String) }))
  })

  it('dismisses a failure without clearing the sheet that exists', async () => {
    runGeneration.mockResolvedValue(FAILED)
    await generateAnd(withSheet())
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByAltText('Mia reference sheet')).toBeTruthy()
  })
})

describe('switching characters while a sheet is generating', () => {
  it('keeps following the same job and stores the sheet once, not twice', async () => {
    let finish: (job: JobSnapshot) => void = () => undefined
    const shared = new Promise<JobSnapshot>((resolve) => { finish = resolve })
    runGeneration.mockReturnValue(shared)

    const view = shown(mia())
    await startGeneration()
    expect(screen.getByTestId('sheet-generating')).toBeTruthy()

    // Coming back asks the shared runner for the run, which hands back the same job.
    resumeGeneration.mockImplementation(({ blockId }: { blockId: string }) =>
      (blockId === 'character_sheet_c1' ? { jobId: 'job-1', promise: shared } : null))

    view.rerender(box(nina()))
    expect(screen.getByRole('button', { name: 'Generate sheet' })).toBeTruthy()
    expect(abortPoll).not.toHaveBeenCalled() // leaving the character does not end the run
    expect(cancelResumedGeneration).not.toHaveBeenCalled() // nor cancel the job the user paid for

    view.rerender(box(mia()))
    expect(await screen.findByTestId('sheet-generating')).toBeTruthy() // the same run, taken up again

    finish(DONE)
    await waitFor(() => expect(api.updateCharacter).toHaveBeenCalledWith('c1', { sheet_id: expect.any(String) }))
    expect(vi.mocked(api.uploadCharacterMedia)).toHaveBeenCalledTimes(1) // both followers settled on one job
    expect(runGeneration).toHaveBeenCalledTimes(1) // and nothing was sent again
  })

  it('stores the sheet on the character it was made for, even when another is on screen', async () => {
    let finish: (job: JobSnapshot) => void = () => undefined
    runGeneration.mockReturnValue(new Promise<JobSnapshot>((resolve) => { finish = resolve }))

    const view = shown(mia())
    await startGeneration()
    view.rerender(box(nina()))
    finish(DONE)

    await waitFor(() => expect(api.uploadCharacterMedia).toHaveBeenCalledWith('c1', expect.any(File), 'image', expect.anything()))
    expect(api.updateCharacter).toHaveBeenCalledWith('c1', { sheet_id: expect.any(String) })
    expect(vi.mocked(api.uploadCharacterMedia).mock.calls.every((c) => c[0] === 'c1')).toBe(true)
    expect(vi.mocked(api.updateCharacter).mock.calls.every((c) => c[0] === 'c1')).toBe(true)
  })

  it('retries with the request that was sent, after the box was built again around a failure', async () => {
    const AGAIN = job({ status: 'COMPLETED', job_id: 'job-2', outputs: [{ kind: 'image', url: 'https://cdn/s2.png', local_url: '/outputs/jobs/job-2/sheet.png' }] })
    runGeneration.mockResolvedValue(FAILED)
    const view = shown(mia())
    await startGeneration()
    expect(await screen.findByRole('alert')).toHaveTextContent('The provider refused the image.')
    view.unmount()

    runGeneration.mockResolvedValue(AGAIN)
    shown(mia())
    // The rebuilt box still knows the run ended and what was sent, and does not ask again.
    expect(await screen.findByRole('alert')).toHaveTextContent('The provider refused the image.')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(runGeneration).toHaveBeenCalledTimes(2))
    const [, second] = runGeneration.mock.calls as unknown as Array<[{ blockId: string; request: GenerationRequest }]>
    expect(second[0].blockId).toBe('character_sheet_c1')
    expect(second[0].request.params.prompt).toBe('Make the sheet.')
    expect(second[0].request.references).toHaveLength(1)
    await waitFor(() => expect(api.updateCharacter).toHaveBeenCalledWith('c1', { sheet_id: expect.any(String) }))
  })
})

describe('a sheet job that outlived a reload', () => {
  it('follows the pending job and stores its sheet, without sending it again', async () => {
    let finish: (job: JobSnapshot) => void = () => undefined
    resumeGeneration.mockReturnValue({ jobId: 'job-1', promise: new Promise<JobSnapshot>((resolve) => { finish = resolve }) })
    shown(mia())
    expect(await screen.findByTestId('sheet-generating')).toBeTruthy()
    expect(screen.getByText('Generating the sheet')).toBeTruthy()
    expect(runGeneration).not.toHaveBeenCalled()

    finish(DONE)
    await waitFor(() => expect(api.updateCharacter).toHaveBeenCalledWith('c1', { sheet_id: expect.any(String) }))
    expect(runGeneration).not.toHaveBeenCalled()
    expect(screen.queryByTestId('sheet-generating')).toBeNull()
  })

  it('follows it only once, and never cancels the job by leaving the page', async () => {
    resumeGeneration.mockReturnValue({ jobId: 'job-1', promise: new Promise<JobSnapshot>(() => undefined) })
    const view = shown(mia())
    await waitFor(() => expect(resumeGeneration).toHaveBeenCalledTimes(1))
    view.rerender(
      <SWRConfig value={{ provider: () => new Map() }}>
        <CharacterSheet character={{ ...mia(), name: 'Mia R' }} actions={sheetActions} />
      </SWRConfig>,
    )
    await waitFor(() => expect(resumeGeneration).toHaveBeenCalledTimes(1))
    view.unmount()
    expect(cancelResumedGeneration).not.toHaveBeenCalled()
  })

  it('shows a broken pending job as a failure with a way out', async () => {
    resumeGeneration.mockReturnValue({ jobId: 'job-1', promise: Promise.reject(new Error('The job status could not be read.')) })
    shown(mia())
    expect(await screen.findByRole('alert')).toHaveTextContent('The job status could not be read.')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })
})
