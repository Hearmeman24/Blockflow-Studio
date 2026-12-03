'use client'

import { useRef, useState, type DragEvent, type HTMLAttributes, type ReactNode, type Ref } from 'react'

/** Drag-and-drop target that highlights while files are over it. */
export function DropTarget({ onFiles, children, className, rootRef, rootProps, testId = 'loader-drop-zone' }: {
  onFiles: (files: File[]) => void
  children: (dragging: boolean) => ReactNode
  className?: string
  rootRef?: Ref<HTMLDivElement>
  /** The root's test id; loaders keep the default. */
  testId?: string
  /** Extra attributes for the root element, such as `tabIndex` or `onKeyDown`. */
  rootProps?: Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'children' | 'onDrop' | 'onDragEnter' | 'onDragOver' | 'onDragLeave'>
}) {
  const [dragging, setDragging] = useState(false)
  const depth = useRef(0)
  return (
    <div
      {...rootProps}
      ref={rootRef}
      data-testid={testId}
      className={className}
      onDragEnter={(e) => { e.preventDefault(); depth.current += 1; setDragging(true) }}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={() => { depth.current = Math.max(0, depth.current - 1); if (depth.current === 0) setDragging(false) }}
      onDrop={(e: DragEvent) => {
        e.preventDefault()
        e.stopPropagation()
        depth.current = 0
        setDragging(false)
        onFiles(Array.from(e.dataTransfer?.files ?? []))
      }}
    >
      {children(dragging)}
    </div>
  )
}
