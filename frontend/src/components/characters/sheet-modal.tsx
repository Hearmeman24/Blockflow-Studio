'use client'

/**
 * The "Generate character sheet" modal.
 *
 * A sheet is one of the character's own images the user marks as its reference
 * sheet: this modal only chooses the images, the prompt and the settings, and
 * hands the panel one complete request (`buildSheetRequest`) - the panel owns
 * the run (`lib/characters/sheet-state`). Every model fact comes from the
 * ledger: `sheetModels` decides what can be offered, `GenerationSettings`
 * renders what the model takes, and `useCostEstimate` prices the request
 * before the user clicks Generate - the click is the yes.
 */
import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { Check, ImagePlus } from 'lucide-react'
import { toast } from 'sonner'
import { AlertPanel } from '@/components/alert-panel'
import { EmptyState } from '@/components/empty-state'
import { CostEstimateChip } from '@/components/byok/cost-chip'
import { GenerationSettings } from '@/components/byok/generation-settings'
import { MediaThumb } from '@/components/byok/media-thumb'
import { ModelSelect } from '@/components/byok/model-select'
import { ProviderSelect } from '@/components/byok/provider-select'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { defaultProvider, findModel, getModeSpec, modeName, providerName } from '@/lib/byok/catalog'
import { checkReferences, countOf } from '@/lib/byok/check-references'
import { formatAmount } from '@/lib/byok/cost'
import { EMPTY_PARAMS, reconcileParams, type ParamChange, type ParamState } from '@/lib/byok/params'
import { useCostEstimate, shownEstimate } from '@/lib/byok/use-cost-estimate'
import { useProviderCatalog } from '@/lib/byok/use-provider-catalog'
import type { GenerationRequest, ProviderId } from '@/lib/byok/types'
import { saveSheetPrompt } from '@/lib/characters/api'
import {
  SHEET_MODE,
  SHEET_REFERENCE_CAP,
  buildSheetRequest,
  chooseSheetReferences,
  sheetModels,
  sheetOf,
  sheetParamsFor,
  sheetReferenceChoices,
  sheetRequestReferences,
} from '@/lib/characters/sheet'
import { defaultFace } from '@/lib/characters/use-characters'
import type { Character, SheetPrompt } from '@/lib/characters/types'
import { errorMessage } from '@/lib/resource'
import { cn } from '@/lib/utils'

export interface SheetModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  character: Character
  /** From GET /api/characters/sheet/prompt; the text the prompt field starts from. */
  prompt: SheetPrompt
  /** A sheet run is already in flight: generating is blocked with a visible reason. */
  busy: boolean
  /** The whole validate/estimate/submit body, built by `buildSheetRequest`. */
  onGenerate: (request: GenerationRequest) => void
}

/** The character count appears only near the limit: this much of it or over. */
const COUNT_NEAR_RATIO = 0.9

/** The value of a `ParamChange.field` in `params`, to drop notices the user has fixed. */
function fieldValue(params: ParamState, field: string): unknown {
  return field.startsWith('settings.') ? params.settings[field.slice('settings.'.length)] : params[field as keyof ParamState]
}

export function SheetModal({ open, onOpenChange, character, prompt, busy, onGenerate }: SheetModalProps) {
  const promptId = useId()
  const catalogState = useProviderCatalog()
  const catalog = catalogState.load.status === 'ready' ? catalogState.load.catalog : undefined
  const cap = prompt.max_references > 0 ? prompt.max_references : SHEET_REFERENCE_CAP

  // The panel mounts this modal when it opens and unmounts it when it closes, so
  // what a sheet is built from is chosen here, once: the current sheet image, or
  // the character's face when it has none.
  const [providerChoice, setProviderChoice] = useState<ProviderId | null>(null)
  const [model, setModel] = useState<string | null>(null)
  const [params, setParams] = useState<ParamState>(EMPTY_PARAMS)
  const [promptText, setPromptText] = useState(prompt.prompt)
  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    const pre = sheetOf(character) ?? defaultFace(character)
    return pre ? [pre.id] : []
  })
  const [changes, setChanges] = useState<ParamChange[]>([])
  const [refusal, setRefusal] = useState<string | null>(null)

  const choices = useMemo(() => sheetReferenceChoices(character), [character])
  const sheet = sheetOf(character)
  const references = useMemo(() => chooseSheetReferences(character, selectedIds, cap), [character, selectedIds, cap])

  // ---- Provider and model, all from the ledger ----
  /** The first configured provider, until the user picks another one. */
  const provider = providerChoice ?? (catalog ? defaultProvider(catalog) : null)

  const eligible = useMemo(
    () => (catalog && provider ? sheetModels(catalog, provider, Math.max(1, references.length)) : []),
    [catalog, provider, references.length],
  )
  const eligibleIds = useMemo(() => eligible.map((m) => m.id), [eligible])

  // Keep the chosen model one that can actually serve this request: the first
  // eligible one when none is chosen, and a new one (with the params
  // reconciled, and a notice for every reset value) when the count outgrows it.
  // The catalog arrives from the backend while the modal is open, so this is a
  // synchronization with it - the only way to preselect a model without asking
  // for the prompt to be sent blind.
  useEffect(() => {
    if (!open || !catalog || !provider) return
    const ids = sheetModels(catalog, provider, Math.max(1, references.length)).map((m) => m.id)
    if (model !== null ? ids.includes(model) : ids.length === 0) return
    const next = ids[0] ?? null
    if (!next) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the catalog arrives from the backend while the modal is open, and the selection has to follow it.
      setModel(null)
      setChanges([])
      return
    }
    const nextSpec = getModeSpec(catalog, provider, next, SHEET_MODE, params.settings)
    if (nextSpec) {
      if (model === null) {
        setParams(sheetParamsFor(nextSpec))
        setChanges([])
      } else {
        const where = `${findModel(catalog, next)?.name ?? next} on ${providerName(catalog, provider)}`
        const result = reconcileParams(nextSpec, params, where)
        setParams(result.params)
        setChanges(result.changes)
      }
    }
    setModel(next)
  }, [open, catalog, provider, model, references.length, params])

  const spec = catalog && provider && model
    ? getModeSpec(catalog, provider, model, SHEET_MODE, params.settings)
    : null
  const names = {
    model: model && catalog ? findModel(catalog, model)?.name ?? model : 'this model',
    provider: provider && catalog ? providerName(catalog, provider) : 'the provider',
    mode: modeName(catalog, SHEET_MODE),
  }

  const selectProvider = useCallback((next: ProviderId) => {
    setProviderChoice(next)
    if (!catalog || !model) return
    const nextSpec = getModeSpec(catalog, next, model, SHEET_MODE, params.settings)
    if (!nextSpec) {
      setChanges([])
      return
    }
    const result = reconcileParams(nextSpec, params, `${findModel(catalog, model)?.name ?? model} on ${providerName(catalog, next)}`)
    setParams(result.params)
    setChanges(result.changes)
  }, [catalog, model, params])

  const selectModel = useCallback((next: string) => {
    setModel(next)
    if (!catalog || !provider) return
    const nextSpec = getModeSpec(catalog, provider, next, SHEET_MODE, params.settings)
    if (!nextSpec) {
      setChanges([])
      return
    }
    const result = reconcileParams(nextSpec, params, `${findModel(catalog, next)?.name ?? next} on ${providerName(catalog, provider)}`)
    setParams(result.params)
    setChanges(result.changes)
  }, [catalog, provider, params])

  const updateParams = useCallback((next: ParamState) => {
    if (catalog && provider && model) {
      // A variant setting (GPT Image tier) can change which fields exist.
      const nextSpec = getModeSpec(catalog, provider, model, SHEET_MODE, next.settings)
      if (nextSpec && nextSpec !== spec) {
        const result = reconcileParams(nextSpec, next, `${names.model} on ${names.provider}`)
        setParams(result.params)
        setChanges(result.changes)
        return
      }
    }
    setParams(next)
    setChanges((current) => current.filter((change) => fieldValue(next, change.field) === fieldValue(params, change.field)))
  }, [catalog, provider, model, spec, names.model, names.provider, params])

  const toggleReference = (mediaId: string) => {
    setRefusal(null)
    if (selectedIds.includes(mediaId)) {
      setSelectedIds(selectedIds.filter((id) => id !== mediaId))
    } else if (selectedIds.length >= cap) {
      setRefusal(`A sheet uses at most ${cap} ${cap === 1 ? 'image' : 'images'}. Deselect one first.`)
    } else {
      setSelectedIds([...selectedIds, mediaId])
    }
  }

  // ---- What Generate would send, and why it may not yet ----
  const referenceIssues = spec && references.length > 0
    ? checkReferences(spec, sheetRequestReferences(references), {
      modelName: names.model, providerName: names.provider, modeName: names.mode,
    }).filter((issue) => issue.severity === 'error')
    : []
  const promptMax = spec?.prompt.max_length ?? null
  const reasons: string[] = []
  if (choices.length > 0 && references.length === 0) reasons.push('Choose at least one image to build the sheet from.')
  if (catalog && !provider) reasons.push('No provider key is configured. Add a provider API key in Settings.')
  else if (catalog && provider && !spec) reasons.push(`No model on ${names.provider} can take a prompt with ${countOf(Math.max(1, references.length), 'image')}.`)
  if (!promptText.trim()) reasons.push('The sheet needs a prompt.')
  else if (promptMax !== null && promptText.length > promptMax) reasons.push(`The prompt is over the ${names.model} limit of ${promptMax} characters. Trim it.`)
  reasons.push(...referenceIssues.map((issue) => issue.message))
  if (busy) reasons.push('A sheet is already generating.')
  const valid = reasons.length === 0

  const request = useMemo(() => {
    if (!valid || !spec || !provider || !model) return null
    return buildSheetRequest({ provider, model, params, prompt: promptText, references }, spec)
  }, [valid, spec, provider, model, params, promptText, references])

  // The prompt never changes the price, so it is left out: typing does not re-request.
  const estimateRequest = useMemo(() => {
    if (!request) return null
    const paramsWithoutPrompt = { ...request.params }
    delete paramsWithoutPrompt.prompt
    return { ...request, params: paramsWithoutPrompt }
  }, [request])
  const cost = useCostEstimate(estimateRequest, { enabled: request !== null })
  const shown = shownEstimate(cost.result)
  const generateLabel = shown.estimate
    ? `Generate sheet · ${formatAmount(shown.estimate.amount, shown.estimate.unit)}`
    : 'Generate sheet'

  const generate = () => {
    if (!request) return
    // The user's yes is the click: saving the prompt must never block it.
    void saveSheetPrompt(promptText).catch((err) => toast.error(errorMessage(err)))
    onGenerate(request)
    onOpenChange(false)
  }

  const showCount = promptMax !== null
    && (promptText.length > promptMax || promptText.length >= Math.ceil(promptMax * COUNT_NEAR_RATIO))

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Generate character sheet</DialogTitle>
          <DialogDescription>
            One new sheet for {character.name}, built from its own images. It joins the character&rsquo;s references.
          </DialogDescription>
        </DialogHeader>

        {choices.length === 0 ? (
          <EmptyState
            icon={ImagePlus}
            title="Add an image reference first"
            description="This character has no images yet. Upload an image, then generate the sheet from it."
          />
        ) : (
          <div className="flex flex-col gap-3">
            <div role="group" aria-label="Reference images" className="flex flex-col gap-1.5">
              <div className="flex items-baseline justify-between">
                <span className="text-sm leading-none font-medium">Images</span>
                <span className="text-muted-foreground text-3xs">up to {cap}</span>
              </div>
              <div className="grid grid-cols-4 gap-2">
                {choices.map((item) => {
                  const selected = selectedIds.includes(item.id)
                  return (
                    <Button
                      key={item.id}
                      type="button"
                      variant="outline"
                      aria-pressed={selected}
                      onClick={() => toggleReference(item.id)}
                      className={cn('relative aspect-square h-auto overflow-hidden p-0', selected && 'ring-2 ring-ring')}
                    >
                      <MediaThumb kind="image" src={item.local} label={item.label} />
                      {selected && (
                        <span className="bg-primary text-primary-foreground absolute top-1 right-1 rounded-full p-0.5">
                          <Check aria-hidden className="size-3" />
                        </span>
                      )}
                      <span className="bg-background/80 text-3xs pointer-events-none absolute inset-x-0 bottom-0 truncate px-1 py-0.5">
                        {item.label}{sheet?.id === item.id ? ' · Current sheet' : ''}
                      </span>
                    </Button>
                  )
                })}
              </div>
              {refusal && (
                <p role="status" className="text-warning text-2xs">{refusal}</p>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={promptId}>Sheet prompt</Label>
                {promptText !== prompt.default && (
                  <Button type="button" variant="ghost" size="xs" onClick={() => setPromptText(prompt.default)}>
                    Reset to default
                  </Button>
                )}
              </div>
              <Textarea
                id={promptId}
                value={promptText}
                onChange={(e) => setPromptText(e.target.value)}
                rows={5}
              />
              {showCount && (
                <p
                  data-testid="prompt-count"
                  className={cn('text-3xs text-right tabular-nums', promptText.length > (promptMax ?? 0) ? 'text-destructive' : 'text-muted-foreground')}
                >
                  {promptText.length} / {promptMax}
                </p>
              )}
            </div>

            {catalog && provider && (
              <div className="grid grid-cols-2 gap-2">
                <ProviderSelect catalog={catalog} value={provider} onChange={selectProvider} />
                <ModelSelect
                  catalog={catalog}
                  mode={SHEET_MODE}
                  provider={provider}
                  models={eligibleIds}
                  value={model}
                  onChange={selectModel}
                />
              </div>
            )}
            {catalog && !provider && (
              <ProviderSelect catalog={catalog} value={provider} onChange={selectProvider} />
            )}
            {!catalog && <Skeleton className="h-9" />}
            {catalogState.load.status === 'error' && (
              <AlertPanel variant="error">
                <p>Could not load the provider catalog.</p>
                <Button type="button" variant="outline" size="xs" onClick={catalogState.retry}>Try again</Button>
              </AlertPanel>
            )}

            {spec && (
              <GenerationSettings
                spec={spec}
                params={params}
                onChange={updateParams}
                changes={changes}
                onDismissChanges={() => setChanges([])}
                where={`${names.model} on ${names.provider}`}
                trailing={(
                  <CostEstimateChip
                    estimate={shown.estimate}
                    unavailable={shown.unavailable}
                    providerName={provider ? names.provider : undefined}
                  />
                )}
              />
            )}

            {reasons.length > 0 && (
              <ul data-testid="sheet-modal-reasons" className="text-muted-foreground flex flex-col gap-0.5 text-2xs">
                {reasons.map((reason) => <li key={reason}>{reason}</li>)}
              </ul>
            )}
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button onClick={generate} disabled={!valid}>{generateLabel}</Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
