'use client'

import type { ComponentType } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'

import { AboutSection } from './about-section'
import { ApiKeysSection } from './api-keys-section'
import { CostsSection } from './costs-section'
import { FilesSection } from './files-section'
import { KeyboardSection } from './keyboard-section'
import { SETTINGS_TABS, SettingsLayout, type SettingsTabId } from './layout'
import { PromptWriterSection } from './prompt-writer-section'

const SECTIONS: Record<SettingsTabId, ComponentType> = {
  credentials: ApiKeysSection,
  'prompt-writer': PromptWriterSection,
  storage: FilesSection,
  costs: CostsSection,
  keyboard: KeyboardSection,
  app: AboutSection,
}

// Derived from SETTINGS_TABS so a new section can't drift out of the guard.
export function isSettingsTab(value: string | null): value is SettingsTabId {
  return SETTINGS_TABS.some((t) => t.id === value)
}

export function SettingsPageBody() {
  const router = useRouter()
  const params = useSearchParams()
  const rawTab = params?.get('tab') ?? null
  const activeTab: SettingsTabId = isSettingsTab(rawTab) ? rawTab : 'credentials'

  const hrefFor = (tab: SettingsTabId) => {
    const next = new URLSearchParams(params?.toString() ?? '')
    next.set('tab', tab)
    return `/settings?${next.toString()}`
  }

  const Section = SECTIONS[activeTab]
  return (
    <SettingsLayout activeTab={activeTab} hrefFor={hrefFor} onTabChange={(tab) => router.replace(hrefFor(tab))}>
      <Section />
    </SettingsLayout>
  )
}
