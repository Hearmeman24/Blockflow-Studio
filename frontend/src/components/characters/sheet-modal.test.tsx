/**
 * The "Generate character sheet" modal: it preselects the character's own
 * images, offers only the image-to-image models that can take a prompt and
 * the chosen number of images, prices the request before the user pays, and
 * hands the panel one complete GenerationRequest. The characters API is
 * mocked; the provider catalog and `/api/generation/estimate` come from the
 * BYOK fetch harness over the real catalog fixtures.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Character, SheetPrompt } from '@/lib/characters/types'
import * as api from '@/lib/characters/api'
import { CATALOG_BOTH } from '@/lib/byok/__fixtures__'
import { stubGenerationFetch } from '@/test-utils/byok-harness'
import { SheetModal, type SheetModalProps } from './sheet-modal'
import { character, media, mia, renderWithSWR } from './__tests__/harness'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/characters/api', async (orig) => {
  const real = await orig<typeof import('@/lib/characters/api')>()
  return {
    CHARACTERS_URL: real.CHARACTERS_URL,
    getSheetPrompt: vi.fn(),
    saveSheetPrompt: vi.fn(async () => undefined),
  }
})

const DEFAULT_TEXT = 'Make a character reference sheet: front view, side view and back view on a neutral background.'
const sheetPrompt = (over: Partial<SheetPrompt> = {}): SheetPrompt => ({
  prompt: DEFAULT_TEXT,
  default: DEFAULT_TEXT,
  saved: null,
  max_references: 5,
  ...over,
})

/** Mia with `i1` marked as its current sheet. */
const miaWithSheet = () => ({ ...mia(), sheet_id: 'i1' })
const withImages = (n: number, over: Partial<Character> = {}): Character =>
  character('c9', {
    name: 'Nina',
    media: Array.from({ length: n }, (_, i) => media(`img${i + 1}`, 'image', i)),
    default_face_id: 'img1',
    ...over,
  })

function renderModal(over: Partial<SheetModalProps> = {}) {
  const onGenerate = vi.fn()
  const onOpenChange = vi.fn()
  renderWithSWR(
    <SheetModal
      open
      onOpenChange={onOpenChange}
      character={over.character ?? mia()}
      prompt={over.prompt ?? sheetPrompt()}
      busy={over.busy ?? false}
      onGenerate={onGenerate}
    />,
  )
  return { onGenerate, onOpenChange }
}

const tiles = () => within(screen.getByRole('group', { name: 'Reference images' })).getAllByRole('button')
const tileFor = (label: string) => tiles().find((t) => t.textContent?.includes(label.split('.')[0]))!
const promptBox = () => screen.getByRole('textbox', { name: 'Sheet prompt' }) as HTMLTextAreaElement
const generateButton = () => screen.getByRole('button', { name: /^Generate sheet/ })

async function chooseModel(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole('combobox', { name: 'Model' }))
  await user.click(screen.getAllByRole('option').find((o) => optionName(o) === name)!)
}

async function chooseProvider(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole('combobox', { name: 'Provider' }))
  await user.click(screen.getAllByRole('option').find((o) => o.textContent?.startsWith(name))!)
}

const optionName = (o: HTMLElement) => {
  const copy = within(o).getByTestId('model-option-name').cloneNode(true) as HTMLElement
  copy.querySelectorAll('.sr-only').forEach((el) => el.remove())
  return copy.textContent
}

const modelOptionNames = () => screen.getAllByRole('option').map(optionName)

beforeEach(() => {
  vi.clearAllMocks()
  stubGenerationFetch({ catalog: CATALOG_BOTH })
})
afterEach(() => vi.unstubAllGlobals())

describe('SheetModal preselection', () => {
  it('opens on the current sheet, the configured provider, the first sheet model and the backend prompt', async () => {
    const user = userEvent.setup()
    renderModal({ character: miaWithSheet() })
    await screen.findByRole('combobox', { name: 'Provider' })
    expect(screen.getByRole('combobox', { name: 'Provider' })).toHaveTextContent('Kie')
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveTextContent('Seedream 5 Pro')
    expect(promptBox()).toHaveValue(DEFAULT_TEXT)
    expect(tileFor('i1.png')).toHaveAttribute('aria-pressed', 'true')
    expect(tileFor('i2.png')).toHaveAttribute('aria-pressed', 'false')
    expect(tileFor('i1')).toHaveTextContent('Current sheet')
    // sheetParamsFor on Seedream 5 Pro (Kie): 3:4 and PNG; the model has no resolution field.
    await user.click(screen.getByRole('combobox', { name: 'Model' }))
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Aspect ratio: 3:4' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Output format: png' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Resolution: / })).toBeNull()
    expect(generateButton()).toBeEnabled()
  })

  it('with no sheet, preselects the default face and no tile claims the sheet', () => {
    renderModal({ character: mia() })
    expect(tileFor('i2.png')).toHaveAttribute('aria-pressed', 'true')
    expect(tileFor('i1.png')).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByText('Current sheet')).toBeNull()
  })

  it('offers only the character\u2019s images as reference tiles', () => {
    renderModal({ character: mia() })
    expect(tiles().map((t) => t.textContent)).toHaveLength(2)
    expect(tileFor('i1.png')).toBeInTheDocument()
    expect(tileFor('i2.png')).toBeInTheDocument()
  })
})

describe('SheetModal models', () => {
  it('offers exactly the image models that take a prompt and the chosen images; the upscaler is never offered', async () => {
    const user = userEvent.setup()
    renderModal({ character: mia() })
    await screen.findByRole('combobox', { name: 'Model' })
    await user.click(screen.getByRole('combobox', { name: 'Model' }))
    expect(modelOptionNames()).toEqual([
      'Seedream 5 Pro', 'Seedream 5 Flash', 'Seedream 5.5', 'GPT Image 2.6', 'MiniMax H3 Image', 'Nano Banana 3',
    ])
    expect(screen.queryByRole('option', { name: /Image Upscaler/ })).toBeNull()
  })

  it('on PiAPI it offers only the models PiAPI can serve', async () => {
    const user = userEvent.setup()
    renderModal({ character: mia() })
    await screen.findByRole('combobox', { name: 'Provider' })
    await chooseProvider(user, 'PiAPI')
    await user.click(screen.getByRole('combobox', { name: 'Model' }))
    expect(modelOptionNames()).toEqual(['Seedream 5 Pro', 'Seedream 5 Lite'])
  })

  it('a model that cannot take the chosen number of images is not offered, and the selection moves to one that can', async () => {
    const user = userEvent.setup()
    renderModal({ character: withImages(12), prompt: sheetPrompt({ max_references: 12 }) })
    for (let i = 2; i <= 11; i++) await user.click(tileFor(`img${i}`))
    expect(tiles().filter((t) => t.getAttribute('aria-pressed') === 'true')).toHaveLength(11)
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveTextContent('GPT Image 2.6')
    await user.click(screen.getByRole('combobox', { name: 'Model' }))
    expect(modelOptionNames()).toEqual(['GPT Image 2.6', 'MiniMax H3 Image', 'Nano Banana 3'])
  })
})

describe('SheetModal reference cap', () => {
  it('refuses a reference past the cap with a visible one-line reason', async () => {
    const user = userEvent.setup()
    renderModal({ character: withImages(6), prompt: sheetPrompt({ max_references: 5 }) })
    for (let i = 2; i <= 5; i++) await user.click(tileFor(`img${i}`))
    await user.click(tileFor('img6'))
    expect(screen.getByRole('status')).toHaveTextContent('A sheet uses at most 5 images. Deselect one first.')
    expect(tileFor('img6')).toHaveAttribute('aria-pressed', 'false')
    await user.click(tileFor('img1'))
    await user.click(tileFor('img6'))
    expect(tileFor('img6')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('the request carries the chosen images as local references, in the character\u2019s order', async () => {
    const user = userEvent.setup()
    const { onGenerate } = renderModal({ character: mia() })
    await user.click(tileFor('i1.png'))
    await user.click(generateButton())
    const [request] = onGenerate.mock.calls[0] as [{ references: unknown[] }]
    expect(request.references).toEqual([
      { kind: 'image', role: 'reference', local: '/outputs/characters/c1/i1.png', size_bytes: 10 },
      { kind: 'image', role: 'reference', local: '/outputs/characters/c1/i2.png', size_bytes: 10 },
    ])
  })

  it('a character with only videos says to add an image first and shows no model noise', () => {
    const onlyVideos = character('c7', { name: 'Vee', media: [media('v1', 'video', 0), media('a1', 'audio', 0)] })
    renderModal({ character: onlyVideos })
    expect(screen.getByText('Add an image reference first')).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Model' })).toBeNull()
    expect(screen.queryByRole('group', { name: 'Reference images' })).toBeNull()
  })
})

describe('SheetModal prompt field', () => {
  it('Reset to default appears while the text differs from the default and restores it', async () => {
    const user = userEvent.setup()
    renderModal({ character: mia() })
    expect(screen.queryByRole('button', { name: 'Reset to default' })).toBeNull()
    fireEvent.change(promptBox(), { target: { value: 'my own sheet prompt' } })
    await user.click(screen.getByRole('button', { name: 'Reset to default' }))
    expect(promptBox()).toHaveValue(DEFAULT_TEXT)
    expect(screen.queryByRole('button', { name: 'Reset to default' })).toBeNull()
  })

  it('the character count appears near the model\u2019s limit, and over it Generate is blocked with a reason', async () => {
    renderModal({ character: mia() })
    await screen.findByRole('combobox', { name: 'Model' })
    fireEvent.change(promptBox(), { target: { value: 'x'.repeat(10) } })
    expect(screen.queryByText('10 / 5000')).toBeNull()
    fireEvent.change(promptBox(), { target: { value: 'x'.repeat(4600) } })
    expect(screen.getByText('4600 / 5000')).toBeInTheDocument()
    expect(generateButton()).toBeEnabled()
    fireEvent.change(promptBox(), { target: { value: 'x'.repeat(5010) } })
    expect(screen.getByText('5010 / 5000')).toBeInTheDocument()
    expect(screen.getByTestId('sheet-modal-reasons')).toHaveTextContent(/over the .*limit of 5000 characters/)
    expect(generateButton()).toBeDisabled()
  })
})

describe('SheetModal cost and Generate', () => {
  it('the Generate button carries the estimate once it arrives', async () => {
    stubGenerationFetch({
      catalog: CATALOG_BOTH,
      estimate: () => ({ body: { ok: true, estimate: { amount: 0.04, unit: 'usd', confidence: 'listed' } } }),
    })
    renderModal({ character: mia() })
    expect(await screen.findByRole('button', { name: 'Generate sheet · $0.04' }, { timeout: 2000 })).toBeEnabled()
    expect(screen.getByTestId('cost-estimate-chip')).toBeInTheDocument()
  })

  it('clicking Generate hands over the whole request, saves the prompt text, and closes', async () => {
    const user = userEvent.setup()
    const { onGenerate, onOpenChange } = renderModal({ character: miaWithSheet() })
    const edited = `${DEFAULT_TEXT} Keep the lighting flat.`
    fireEvent.change(promptBox(), { target: { value: edited } })
    await user.click(generateButton())
    expect(onGenerate).toHaveBeenCalledWith({
      provider: 'kie',
      model: 'seedream-5-pro',
      mode: 'image_to_image',
      params: { settings: { output_format: 'png' }, aspect_ratio: '3:4', prompt: edited },
      references: [{ kind: 'image', role: 'reference', local: '/outputs/characters/c1/i1.png', size_bytes: 10 }],
    })
    expect(api.saveSheetPrompt).toHaveBeenCalledWith(edited)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('Cancel closes without sending or saving anything', async () => {
    const user = userEvent.setup()
    const { onGenerate, onOpenChange } = renderModal({ character: mia() })
    fireEvent.change(promptBox(), { target: { value: 'edited but not sent' } })
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onGenerate).not.toHaveBeenCalled()
    expect(api.saveSheetPrompt).not.toHaveBeenCalled()
  })

  it('without an estimate the button just says Generate sheet, and a failing prompt save only toasts', async () => {
    const user = userEvent.setup()
    vi.mocked(api.saveSheetPrompt).mockRejectedValueOnce(new Error('Could not save the sheet prompt.'))
    const { onGenerate } = renderModal({ character: mia() })
    expect(generateButton()).toHaveTextContent('Generate sheet')
    await user.click(generateButton())
    expect(onGenerate).toHaveBeenCalledTimes(1)
    const { toast } = await import('sonner')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not save the sheet prompt.'))
  })
})

describe('SheetModal reasons', () => {
  it('deselecting every reference explains why Generate is disabled', async () => {
    const user = userEvent.setup()
    const { onGenerate } = renderModal({ character: mia() })
    await user.click(tileFor('i2.png'))
    expect(screen.getByTestId('sheet-modal-reasons')).toHaveTextContent('Choose at least one image to build the sheet from.')
    expect(generateButton()).toBeDisabled()
    await user.click(generateButton())
    expect(onGenerate).not.toHaveBeenCalled()
  })

  it('an empty prompt blocks with a reason', () => {
    renderModal({ character: mia() })
    fireEvent.change(promptBox(), { target: { value: '  ' } })
    expect(screen.getByTestId('sheet-modal-reasons')).toHaveTextContent('The sheet needs a prompt.')
    expect(generateButton()).toBeDisabled()
  })

  it('while busy the button is disabled with the reason', () => {
    renderModal({ character: mia(), busy: true })
    expect(screen.getByTestId('sheet-modal-reasons')).toHaveTextContent('A sheet is already generating.')
    expect(generateButton()).toBeDisabled()
  })

  it('without a configured key it says so and blocks', async () => {
    stubGenerationFetch({
      catalog: { ...CATALOG_BOTH, providers: { kie: { ...CATALOG_BOTH.providers.kie, configured: false }, piapi: { ...CATALOG_BOTH.providers.piapi, configured: false } } },
    })
    renderModal({ character: mia() })
    await screen.findByRole('combobox', { name: 'Provider' })
    expect(screen.getByTestId('sheet-modal-reasons')).toHaveTextContent(/provider key/i)
    expect(generateButton()).toBeDisabled()
  })
})

describe('SheetModal settings reconcile', () => {
  it('a model switch that drops a value says what was reset', async () => {
    const user = userEvent.setup()
    renderModal({ character: mia() })
    await screen.findByRole('combobox', { name: 'Model' })
    await chooseModel(user, 'Seedream 5 Flash')
    await user.click(screen.getByRole('button', { name: 'Resolution: 1K' }))
    await user.click(await screen.findByRole('menuitemradio', { name: '1.5K' }))
    await chooseModel(user, 'GPT Image 2.6')
    expect(await screen.findByText(/Resolution 1\.5K is not available for GPT Image 2\.6 on Kie; reset to 1K\./)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Resolution: 1K' })).toBeInTheDocument()
  })
})
