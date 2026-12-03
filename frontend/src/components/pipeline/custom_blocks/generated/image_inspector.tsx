// AUTO-GENERATED. DO NOT EDIT.
// Source: custom_blocks/image_inspector/frontend.block.tsx
'use client'

import { useEffect, useRef, useState, useCallback } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/empty-state'
import { DropTarget } from '@/components/pipeline/pieces/drop-target'
import { plural } from '@/lib/utils'
import { copyText } from '@/lib/clipboard'
import { useSessionState } from '@/lib/use-session-state'
import { pickFiles } from '@/lib/file-picker'
import { postFile } from '@/lib/post-file'
import {
  PORT_IMAGE,
  type BlockDef,
  type BlockComponentProps,
} from '@/lib/pipeline/registry'

const SAVE_LOCAL_ENDPOINT = '/api/blocks/upload_image_to_tmpfiles/save-local'
const FILE_META_ENDPOINT = '/api/file-metadata'

async function copyPrompt(prompt: string) {
  try {
    await copyText(prompt)
    toast.success('Prompt copied.')
  } catch {
    toast.error('Could not copy the prompt. Select the text and copy it instead.')
  }
}

interface ImageMeta {
  prompt?: string
  negative_prompt?: string
  seed?: number
  model?: string
  software?: string
  width?: number
  height?: number
  [key: string]: unknown
}

interface ImageEntry {
  file: File
  previewUrl: string
  outputUrl?: string
  meta?: ImageMeta | null
  metaLoading?: boolean
}

async function saveLocal(file: File): Promise<string> {
  const data = await postFile(SAVE_LOCAL_ENDPOINT, file)
  if (!data.ok) throw new Error(data.error || 'Save failed')
  return data.image_url as string
}

/** Read embedded generation metadata for a saved `/outputs/...` file. */
export async function fetchMeta(outputUrl: string): Promise<ImageMeta | null> {
  const filename = outputUrl.startsWith('/outputs/')
    ? outputUrl.slice('/outputs/'.length).split('?')[0]
    : ''
  if (!filename) return null
  try {
    const res = await fetch(`${FILE_META_ENDPOINT}/${encodeURIComponent(filename)}`)
    const data = await res.json()
    if (data.ok && data.meta) return data.meta as ImageMeta
  } catch { /* non-critical */ }
  return null
}

function ImageInspectorBlock({ blockId, setOutput, registerExecute, setStatusMessage }: BlockComponentProps) {
  const prefix = `block_${blockId}_`
  const [entries, setEntries] = useState<ImageEntry[]>([])
  const [currentIdx, setCurrentIdx] = useSessionState<number>(`${prefix}current_idx`, 0)
  const containerRef = useRef<HTMLDivElement | null>(null)

  const current = entries[currentIdx] || null
  const total = entries.length

  const openFilePicker = async () => {
    const files = await pickFiles({ slug: 'image_inspector', accept: 'image/*', multiple: true, description: 'Images' })
    if (files) addFiles(files)
  }

  const addFiles = useCallback(async (files: File[]) => {
    const imageFiles = files.filter((f) => f.type.startsWith('image/'))
    if (imageFiles.length === 0) return

    const newEntries: ImageEntry[] = imageFiles.map((file) => ({
      file,
      previewUrl: URL.createObjectURL(file),
      metaLoading: true,
    }))

    setEntries((prev) => {
      const updated = [...prev, ...newEntries]
      // Auto-select first new image if nothing selected
      if (prev.length === 0) setCurrentIdx(0)
      return updated
    })

    // Save each file and fetch metadata
    for (let i = 0; i < newEntries.length; i++) {
      const entry = newEntries[i]
      try {
        const outputUrl = await saveLocal(entry.file)
        const meta = await fetchMeta(outputUrl)
        setEntries((prev) =>
          prev.map((e) =>
            e.previewUrl === entry.previewUrl
              ? { ...e, outputUrl, meta, metaLoading: false }
              : e
          )
        )
      } catch {
        setEntries((prev) =>
          prev.map((e) =>
            e.previewUrl === entry.previewUrl
              ? { ...e, meta: null, metaLoading: false }
              : e
          )
        )
      }
    }
  }, [setCurrentIdx])

  const clearAll = useCallback(() => {
    entries.forEach((e) => URL.revokeObjectURL(e.previewUrl))
    setEntries([])
    setCurrentIdx(0)
  }, [entries, setCurrentIdx])

  const goTo = useCallback((idx: number) => {
    if (total === 0) return
    setCurrentIdx(((idx % total) + total) % total)
  }, [total, setCurrentIdx])

  // Keyboard navigation
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') { e.preventDefault(); goTo(currentIdx - 1) }
      if (e.key === 'ArrowRight') { e.preventDefault(); goTo(currentIdx + 1) }
    }
    el.addEventListener('keydown', handler)
    return () => el.removeEventListener('keydown', handler)
  }, [currentIdx, goTo])

  useEffect(() => {
    registerExecute(async () => {
      const urls = entries.filter((e) => e.outputUrl).map((e) => e.outputUrl!)
      if (urls.length === 0) throw new Error('No images loaded')
      setStatusMessage(`${plural(urls.length, 'image')} ready`)
      setOutput('image', urls.length === 1 ? urls[0] : urls)
    })
  })

  return (
    <DropTarget
      testId="image-inspector-drop-zone"
      onFiles={(files) => void addFiles(files)}
      className="outline-none"
      rootRef={containerRef}
      rootProps={{ tabIndex: 0 }}
    >
      {(isDragging) => total === 0 ? (
        <EmptyState
          className={`min-h-[200px] rounded-md border border-dashed bg-muted/10 py-0 transition-colors ${
            isDragging ? 'border-primary bg-primary/5' : 'border-border/60'
          }`}
          title="Drag & drop images - metadata will be read automatically"
          action={<Button type="button" size="sm" className="h-8 px-4 text-xs" onClick={() => openFilePicker()}>Load Images</Button>}
        />
      ) : (
        <>
          {/* Image + navigation */}
          <div className="relative">
            {current && (
              <img
                src={current.previewUrl}
                alt={current.file.name}
                className="w-full rounded-md object-contain max-h-[240px] bg-black/20"
              />
            )}
            {total > 1 && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Previous image"
                  className="absolute left-1 top-1/2 -translate-y-1/2 size-7 rounded-full bg-black/60 text-sm text-white hover:bg-black/80 hover:text-white"
                  onClick={() => goTo(currentIdx - 1)}
                >
                  ‹
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Next image"
                  className="absolute right-1 top-1/2 -translate-y-1/2 size-7 rounded-full bg-black/60 text-sm text-white hover:bg-black/80 hover:text-white"
                  onClick={() => goTo(currentIdx + 1)}
                >
                  ›
                </Button>
              </>
            )}
            <span className="absolute bottom-1 right-1 bg-black/60 text-white text-4xs px-1.5 py-0.5 rounded">
              {currentIdx + 1} / {total}
            </span>
          </div>

          {/* Metadata */}
          {current && (
            <div className="flex flex-col gap-1 text-3xs">
              {current.metaLoading && (
                <p className="text-muted-foreground">Loading metadata…</p>
              )}
              {current.meta === null && !current.metaLoading && (
                <p className="text-muted-foreground">No embedded metadata found</p>
              )}
              {current.meta && (
                <>
                  {current.meta.prompt && (
                    <div>
                      <div className="flex items-center justify-between">
                        <span className="text-muted-foreground">Prompt</span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="h-auto px-1 py-0 text-4xs text-muted-foreground"
                          onClick={() => void copyPrompt(current.meta!.prompt!)}
                        >
                          Copy
                        </Button>
                      </div>
                      <span className="text-foreground break-words">{current.meta.prompt}</span>
                    </div>
                  )}
                  {current.meta.negative_prompt && (
                    <div>
                      <span className="text-muted-foreground">Negative: </span>
                      <span className="text-foreground break-words">{current.meta.negative_prompt}</span>
                    </div>
                  )}
                  {current.meta.seed != null && (
                    <div>
                      <span className="text-muted-foreground">Seed: </span>
                      <span className="text-foreground">{current.meta.seed}</span>
                    </div>
                  )}
                  {current.meta.model && (
                    <div>
                      <span className="text-muted-foreground">Model: </span>
                      <span className="text-foreground">{current.meta.model}</span>
                    </div>
                  )}
                  {(current.meta.width || current.meta.height) && (
                    <div>
                      <span className="text-muted-foreground">Resolution: </span>
                      <span className="text-foreground">{current.meta.width}x{current.meta.height}</span>
                    </div>
                  )}
                  {current.meta.software && (
                    <div>
                      <span className="text-muted-foreground">Software: </span>
                      <span className="text-foreground">{current.meta.software}</span>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Actions */}
          <div className="grid grid-cols-2 gap-2">
            <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={() => openFilePicker()}>
              Add More
            </Button>
            <Button type="button" variant="destructive" size="sm" className="h-7 text-xs" onClick={clearAll}>
              Clear All
            </Button>
          </div>
        </>
      )}
    </DropTarget>
  )
}

export const blockDef: BlockDef = {
  type: 'imageInspector',
  label: 'Image Inspector',
  description: 'Load images and view embedded generation metadata',
  size: 'lg',
  role: 'image',
  canStart: true,
  inputs: [],
  outputs: [{ name: 'image', kind: PORT_IMAGE }],
  configKeys: ['current_idx'],
  component: ImageInspectorBlock,
}

