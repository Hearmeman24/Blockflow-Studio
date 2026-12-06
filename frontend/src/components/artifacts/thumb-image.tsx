'use client'

/**
 * An output's thumbnail (`lib/artifacts/thumbnail`) as an <img>, or
 * `fallback` when the file has no thumbnail (not under /outputs) or the
 * thumbnail fails to load: the original image, or a video element.
 */
import { useState, type ReactNode, type SyntheticEvent } from 'react'
import { thumbnailUrl, THUMB_WIDTH } from '@/lib/artifacts/thumbnail'

export interface ThumbImageProps {
  src: string
  alt: string
  className?: string
  width?: number
  draggable?: boolean
  onLoad?: (e: SyntheticEvent<HTMLImageElement>) => void
  /** Shown instead when there is no thumbnail or it fails. */
  fallback: ReactNode
  /** Told when the fallback takes over. */
  onFallback?: () => void
}

export function ThumbImage({ src, alt, className, width = THUMB_WIDTH, draggable, onLoad, fallback, onFallback }: ThumbImageProps) {
  const thumb = thumbnailUrl(src, width)
  const [failed, setFailed] = useState<string | null>(null)
  if (!thumb || failed === thumb) return <>{fallback}</>
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={thumb}
      alt={alt}
      loading="lazy"
      decoding="async"
      draggable={draggable}
      onLoad={onLoad}
      onError={() => {
        setFailed(thumb)
        onFallback?.()
      }}
      className={className}
    />
  )
}
