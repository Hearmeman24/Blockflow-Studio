'use client'

import { toast } from 'sonner'

import { StatusBadge } from '@/components/status-badge'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { useMutation } from '@/lib/mutation'
import { errorMessage, type ResourceHandle } from '@/lib/resource'
import { forgetOutputFolder, type OutputFolderStatus } from '@/lib/settings/output-folder'

import { SettingsGroup, SettingsPanel, SettingsRow } from './settings-ui'

const TITLE = 'Earlier output folders'

/** The folders BlockFlow still reads, once there are any. The output folder
 * row reports a failed read. */
export function EarlierFolders({ folder }: { folder: ResourceHandle<OutputFolderStatus> }) {
  const { resource: load, setData } = folder
  const forget = useMutation(async (path: string) => {
    try {
      const status = await forgetOutputFolder(path)
      setData(() => status)
      toast.success(`BlockFlow no longer reads ${path}. Its files were not touched.`)
    } catch (err) {
      toast.error(`Could not update the list: ${errorMessage(err)}`)
    }
  })

  if (load.kind !== 'ready' || load.data.previous.length === 0) return null
  return (
    <SettingsGroup title={TITLE} help="BlockFlow still reads these, so older runs keep working.">
      <SettingsPanel role="list" aria-label={TITLE}>
        {load.data.previous.map((item) => (
          <SettingsRow
            key={item.path}
            role="listitem"
            title={(
              <>
                <span className="min-w-0 break-all font-mono">{item.path}</span>
                {!item.available && <StatusBadge variant="warning">Not found</StatusBadge>}
              </>
            )}
            control={(
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={`Stop reading ${item.path}`}
                    disabled={forget.pending}
                  >
                    Stop reading
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Stop reading this folder?</AlertDialogTitle>
                    <AlertDialogDescription>
                      Files in <span className="break-all font-mono">{item.path}</span> that runs, flows
                      and loaders use will show as missing. Nothing is deleted; you can move the files into
                      the current folder yourself.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction onClick={() => void forget.run(item.path)}>
                      Stop reading
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
          />
        ))}
      </SettingsPanel>
    </SettingsGroup>
  )
}
