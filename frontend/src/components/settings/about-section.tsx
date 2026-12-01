'use client'

import { Button } from '@/components/ui/button'

import { SettingsSection } from './settings-ui'
import { UpdatesSetting } from './updates-setting'

const LINKS = [
  { label: 'GitHub', href: 'https://github.com/Hearmeman24/Blockflow-Studio' },
  { label: 'Documentation', href: 'https://github.com/Hearmeman24/Blockflow-Studio#readme' },
] as const

/** Settings → Updates & about: the version, the update settings and the links. */
export function AboutSection() {
  return (
    <SettingsSection title="Updates & about">
      <UpdatesSetting />
      <ul className="flex flex-wrap gap-6">
        {LINKS.map(({ label, href }) => (
          <li key={label}>
            <Button asChild variant="link" className="px-0 text-link hover:text-link-hover">
              <a href={href} target="_blank" rel="noopener noreferrer">
                {label}{' '}<span className="sr-only">(opens in a new tab)</span>
              </a>
            </Button>
          </li>
        ))}
      </ul>
    </SettingsSection>
  )
}
