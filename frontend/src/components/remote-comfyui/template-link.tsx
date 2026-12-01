import { ExternalLink } from '@/components/external-link'
import { COMPATIBLE_TEMPLATE } from '@/lib/remote-comfyui/template'

/** Where to get a pod that has workflows this block can run. */
export function TemplateLink() {
  return (
    <ExternalLink href={COMPATIBLE_TEMPLATE.url} className="min-h-6 text-2xs">
      {COMPATIBLE_TEMPLATE.name} template
    </ExternalLink>
  )
}
