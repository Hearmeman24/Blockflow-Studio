'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'

import { CREDITS_PANEL_CLEARANCE } from '@/components/credits-panel'
import { PageHeader } from '@/components/page-header'
import { SIDE_NAV_CLEARANCE } from '@/components/sidebar'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'

/** The sections in order. The ids are the `?tab=` values, so they never change. */
export const SETTINGS_TABS = [
  { id: 'credentials', label: 'API keys' },
  { id: 'prompt-writer', label: 'Prompt Writer' },
  { id: 'storage', label: 'Files & history' },
  { id: 'costs', label: 'Costs' },
  { id: 'keyboard', label: 'Keyboard' },
  { id: 'app', label: 'Updates & about' },
] as const

export type SettingsTabId = (typeof SETTINGS_TABS)[number]['id']

interface Props {
  activeTab: SettingsTabId
  hrefFor: (tab: SettingsTabId) => string
  /** Another section was chosen in the phone menu. */
  onTabChange: (tab: SettingsTabId) => void
  children: ReactNode
}

/**
 * The /settings shell: section links beside the section from md up, a section
 * menu above it on phones. Below lg the left inset clears the app's floating
 * side nav; from lg the centred page already does. The top padding clears the
 * nav bar and the credits badge.
 */
export function SettingsLayout({ activeTab, hrefFor, onTabChange, children }: Props) {
  return (
    <div className={cn(
      'mx-auto flex max-w-4xl flex-col gap-6 pr-4 pb-10 lg:px-6',
      SIDE_NAV_CLEARANCE,
      CREDITS_PANEL_CLEARANCE,
    )}>
      <PageHeader title="Settings" />

      <div className="md:hidden">
        <Select
          value={activeTab}
          onValueChange={(value) => {
            const next = SETTINGS_TABS.find((tab) => tab.id === value)
            if (next && next.id !== activeTab) onTabChange(next.id)
          }}
        >
          <SelectTrigger aria-label="Settings section" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper">
            {SETTINGS_TABS.map((tab) => <SelectItem key={tab.id} value={tab.id}>{tab.label}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>

      <div className="flex gap-8">
        <nav aria-label="Settings sections" className="hidden w-44 shrink-0 md:block">
          <ul className="flex flex-col gap-1">
            {SETTINGS_TABS.map((tab) => {
              const active = tab.id === activeTab
              return (
                <li key={tab.id}>
                  <Button
                    asChild
                    variant="ghost"
                    className={cn(
                      'w-full justify-start px-3',
                      active
                        ? 'bg-accent text-accent-foreground dark:hover:bg-accent'
                        : 'text-muted-foreground',
                    )}
                  >
                    <Link href={hrefFor(tab.id)} replace aria-current={active ? 'page' : undefined}>
                      {tab.label}
                    </Link>
                  </Button>
                </li>
              )
            })}
          </ul>
        </nav>

        <div className="min-w-0 flex-1">{children}</div>
      </div>
    </div>
  )
}
