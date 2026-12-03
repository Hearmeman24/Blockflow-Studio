'use client'

import { KEYMAP, type ShortcutCategory } from '@/lib/pipeline/keymap'
import { comboKeys } from '@/lib/settings/key-labels'
import {
  isShortcutEnabled,
  ShortcutPrefsProvider,
  useShortcutPrefs,
} from '@/lib/settings/shortcuts-client'

import { SettingsGroup, SettingsPanel, SettingsSection, SettingsSwitchRow } from './settings-ui'

const CATEGORIES: Record<ShortcutCategory, string> = {
  navigation: 'Move around',
  creation: 'Add blocks',
}

/** Settings → Keyboard: the main switch and one switch per shortcut. */
export function KeyboardSection() {
  return (
    <SettingsSection title="Keyboard" help="Shortcuts work on the canvas when you're not typing in a field.">
      <ShortcutPrefsProvider>
        <Shortcuts />
      </ShortcutPrefsProvider>
    </SettingsSection>
  )
}

function Shortcuts() {
  const { prefs, masterEnabled, setPref, setMaster } = useShortcutPrefs()
  return (
    <>
      <SettingsPanel>
        <SettingsSwitchRow
          title="Use keyboard shortcuts"
          help="Turns all shortcuts on or off."
          checked={masterEnabled}
          onCheckedChange={(checked) => void setMaster(checked)}
        />
      </SettingsPanel>

      {(Object.keys(CATEGORIES) as ShortcutCategory[]).map((category) => (
        <SettingsGroup key={category} title={CATEGORIES[category]}>
          <SettingsPanel>
            {KEYMAP.filter((def) => def.category === category).map((def) => (
              <SettingsSwitchRow
                key={def.id}
                data-testid={`shortcut-row-${def.id}`}
                title={def.description}
                hint={<KeyCombo combo={def.combo} />}
                checked={isShortcutEnabled(prefs, def.id)}
                disabled={!masterEnabled}
                onCheckedChange={(checked) => void setPref(def.id, checked)}
              />
            ))}
          </SettingsPanel>
        </SettingsGroup>
      ))}
    </>
  )
}

/** The keys as symbols, with their names for screen readers. */
function KeyCombo({ combo }: { combo: string }) {
  const keys = comboKeys(combo)
  return (
    <>
      <span aria-hidden="true" className="flex items-center gap-1 text-muted-foreground">
        {keys.flatMap(({ symbol }, i) => [
          ...(i > 0 ? [<span key={`plus-${symbol}`}>+</span>] : []),
          <kbd key={symbol} className="rounded-sm border bg-muted px-2 py-0.5 text-xs text-foreground">{symbol}</kbd>,
        ])}
      </span>
      <span className="sr-only">{keys.map((key) => key.name).join(' + ')}</span>
    </>
  )
}
