// AUTO-GENERATED. DO NOT EDIT.
// Source: custom_blocks/audio_viewer/frontend.block.tsx
'use client'

import { useMemo } from 'react'
import {
  type BlockDef,
  type BlockComponentProps,
} from '@/lib/pipeline/registry'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/empty-state'
import { fileLabel } from '@/lib/byok/references'
import { audioUrls } from '@/lib/media-ref'
import { useViewerHistory } from '@/lib/use-viewer-history'
import { BlockFooter } from '@/components/pipeline/block-footer'
import { DownloadButton } from '@/components/pipeline/download-button'
import { ShowOlderButton } from '@/components/pipeline/viewer-strip'

const PORT_AUDIO = 'audio'

function AudioViewerBlock({ blockId, inputs }: BlockComponentProps) {
  const currentUrls = audioUrls.toDisplayUrls(inputs.audio)
  const {
    history: accumulated, displayUrls, selectedIndex, select: setSelectedIndex, clear, stripStart, hiddenOlder, showOlder,
  } = useViewerHistory(currentUrls)
  const selected = useMemo(() => {
    if (displayUrls.length === 0) return ''
    return displayUrls[Math.min(selectedIndex, displayUrls.length - 1)]
  }, [displayUrls, selectedIndex])

  return (
    <div>
      {displayUrls.length === 0 ? (
        <EmptyState
          className="rounded border border-dashed border-border/60 p-4 py-4"
          title="Connect a block that outputs audio upstream to play it here."
        />
      ) : (
        <>
          <div className="rounded border border-border/60 p-2">
            <audio
              key={selected}
              src={selected}
              controls
              autoPlay={false}
              className="w-full"
            />
          </div>
          {displayUrls.length > 1 && (
            <div className="flex flex-col gap-0.5 max-h-[180px] overflow-y-auto rounded border border-border/60 p-1">
              <ShowOlderButton hidden={hiddenOlder} onClick={showOlder} />
              {displayUrls.slice(stripStart).map((u, j) => {
                const i = stripStart + j
                return (
                  <Button
                    key={u}
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => setSelectedIndex(i)}
                    className={`h-auto w-full justify-start px-1.5 py-1 text-3xs font-mono ${
                      i === selectedIndex
                        ? 'bg-primary/15 text-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <span className="mr-1.5 text-muted-foreground">#{i + 1}</span>
                    <span className="truncate">{fileLabel(u) ?? u}</span>
                  </Button>
                )
              })}
            </div>
          )}
          {accumulated.length > 0 && (
            <Button
              type="button"
              variant="link"
              size="xs"
              onClick={clear}
              className="h-auto justify-start px-0 py-0 text-3xs text-muted-foreground hover:text-foreground"
            >
              clear history
            </Button>
          )}
          <BlockFooter testId="viewer-footer">
            <span className="min-w-0 flex-1 truncate" title={selected}>{selected}</span>
            <DownloadButton url={selected} iconOnly />
          </BlockFooter>
        </>
      )}
    </div>
  )
}

export const blockDef: BlockDef = {
  type: 'audioViewer',
  label: 'Audio Viewer',
  description: 'View audio outputs inline and pass them downstream.',
  size: 'md',
  role: 'loader',
  canStart: false,
  inputs: [
    { name: 'audio', kind: PORT_AUDIO, required: true },
  ],
  outputs: [{ name: 'audio', kind: PORT_AUDIO }],
  forwards: [{ fromInput: 'audio', toOutput: 'audio', when: 'if_present' }],
  suggestedDownstream: [],
  configKeys: [],
  component: AudioViewerBlock,
}

