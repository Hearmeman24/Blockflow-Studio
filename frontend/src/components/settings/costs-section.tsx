'use client'

import { McpBudgetSetting } from './mcp-budget-setting'
import { PriceUpdatesSetting } from './price-updates-setting'
import { SettingsSection } from './settings-ui'

/** Settings → Costs: the MCP budget and the price list. */
export function CostsSection() {
  return (
    <SettingsSection title="Costs">
      <McpBudgetSetting />
      <PriceUpdatesSetting />
    </SettingsSection>
  )
}
