// AUTO-GENERATED. DO NOT EDIT.
// Source: custom_blocks/prompt_from_txt/frontend.block.tsx
'use client'

import { useEffect, useState, useCallback } from 'react'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/empty-state'
import { DropTarget } from '@/components/pipeline/pieces/drop-target'
import { plural } from '@/lib/utils'
import { useSessionState } from '@/lib/use-session-state'
import { pickFiles } from '@/lib/file-picker'
import {
  PORT_TEXT,
  type BlockDef,
  type BlockComponentProps,
} from '@/lib/pipeline/registry'

function PromptFromTxtBlock({ blockId, setOutput, registerExecute, setStatusMessage }: BlockComponentProps) {
  const prefix = `block_${blockId}_`
  const [prompts, setPrompts] = useSessionState<string[]>(`${prefix}prompts`, [])
  const [fileNames, setFileNames] = useSessionState<string[]>(`${prefix}file_names`, [])
  const [expanded, setExpanded] = useState(false)

  const parseFiles = useCallback(async (files: File[]) => {
    const txtFiles = files.filter((f) => f.name.endsWith('.txt') || f.type === 'text/plain')
    if (txtFiles.length === 0) return

    const allPrompts: string[] = []
    const names: string[] = []
    for (const file of txtFiles) {
      const text = await file.text()
      const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0)
      allPrompts.push(...lines)
      names.push(file.name)
    }

    setPrompts((prev) => [...prev, ...allPrompts])
    setFileNames((prev) => [...prev, ...names])
  }, [setPrompts, setFileNames])

  const clearAll = useCallback(() => {
    setPrompts([])
    setFileNames([])
  }, [setPrompts, setFileNames])

  const openFilePicker = useCallback(async () => {
    const selected = await pickFiles({ slug: 'prompt_from_txt', accept: '.txt,text/plain', multiple: true, description: 'Text files' })
    if (selected) parseFiles(selected)
  }, [parseFiles])

  useEffect(() => {
    registerExecute(async () => {
      if (prompts.length === 0) throw new Error('No prompts loaded — add a .txt file first')
      setStatusMessage(`Emitting ${plural(prompts.length, 'prompt')}`)
      setOutput('prompt', prompts.length === 1 ? prompts[0] : prompts)
    })
  })

  const PREVIEW_COUNT = 5

  return (
    <DropTarget
      testId="prompt-from-txt-drop-zone" onFiles={(files) => void parseFiles(files)}>
      {(isDragging) => prompts.length === 0 ? (
        <EmptyState
          className={`min-h-[140px] rounded-md border border-dashed bg-muted/10 py-0 transition-colors ${
            isDragging ? 'border-primary bg-primary/5' : 'border-border/60'
          }`}
          title="Drag & drop .txt files - one prompt per line"
          action={<Button type="button" size="sm" className="h-8 px-4 text-xs" onClick={() => openFilePicker()}>Load .txt Files</Button>}
        />
      ) : (
        <div
          className={`flex flex-col gap-2 rounded-md border p-2 transition-colors ${
            isDragging ? 'border-primary bg-primary/5' : 'border-border/60'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-2xs font-medium">
              {plural(prompts.length, 'prompt')}
            </span>
            <span className="text-3xs text-muted-foreground truncate max-w-[180px]">
              {fileNames.join(', ')}
            </span>
          </div>

          <div className="flex flex-col gap-0.5">
            {prompts.slice(0, expanded ? undefined : PREVIEW_COUNT).map((p, i) => (
              // eslint-disable-next-line react/no-array-index-key -- prompts are positional lines, no stable id
              <p key={i} className="text-3xs text-muted-foreground truncate" title={p}>
                <span className="text-4xs text-muted-foreground/50 mr-1">{i + 1}.</span>
                {p}
              </p>
            ))}
            {prompts.length > PREVIEW_COUNT && (
              <Button
                type="button"
                variant="link"
                size="xs"
                onClick={() => setExpanded(!expanded)}
                className="h-auto justify-start px-0 py-0 text-3xs"
              >
                {expanded ? 'Show less' : `Show all ${prompts.length}`}
              </Button>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={() => openFilePicker()}>
              Add More
            </Button>
            <Button type="button" variant="destructive" size="sm" className="h-7 text-xs" onClick={clearAll}>
              Clear All
            </Button>
          </div>
        </div>
      )}
    </DropTarget>
  )
}

export const blockDef: BlockDef = {
  type: 'promptFromTxt',
  label: 'Prompt From Txt',
  description: 'Load prompts from .txt files — one prompt per line',
  size: 'md',
  role: 'prompt',
  canStart: true,
  suggestedDownstream: ['hitl'],
  inputs: [],
  outputs: [{ name: 'prompt', kind: PORT_TEXT }],
  configKeys: ['prompts', 'file_names'],
  component: PromptFromTxtBlock,
}

