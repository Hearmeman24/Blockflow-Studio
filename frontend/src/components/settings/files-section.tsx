'use client'

import { useResource } from '@/lib/resource'
import { getOutputFolder } from '@/lib/settings/output-folder'

import { EarlierFolders } from './earlier-folders'
import { FileFallbackSetting } from './file-fallback-setting'
import { OutputFolderRow } from './output-folder-row'
import { RunHistoryRow } from './run-history-row'
import { SettingsPanel, SettingsSection } from './settings-ui'

/** Settings → Files & history. The output folder and the earlier folders come
 * from one read, so a change to the first updates the second. */
export function FilesSection() {
  const folder = useResource(() => getOutputFolder(), [])
  return (
    <SettingsSection title="Files & history">
      <SettingsPanel>
        <OutputFolderRow folder={folder} />
        <RunHistoryRow />
      </SettingsPanel>
      <FileFallbackSetting />
      <EarlierFolders folder={folder} />
    </SettingsSection>
  )
}
