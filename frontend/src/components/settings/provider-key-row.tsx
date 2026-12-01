'use client'

import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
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
import { Button, buttonVariants } from '@/components/ui/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import {
  deleteCredential,
  maskedKey,
  refreshProviderCatalog,
  setCredential,
  validateProviderKey,
  type CredentialStatus,
  type KeyCheckResult,
  type KeyProvider,
} from '@/lib/settings/client'

import { createRequestGate, errorMessage } from '@/lib/resource'

import { ProviderSignUpLink } from './provider-keys'
import { SettingsHelp, SettingsRow } from './settings-ui'

interface Props {
  /** The key's status; null while it loads (the row keeps its place). */
  status: CredentialStatus | null
  /** Row name, also used in labels and messages: "Kie" -> "Kie API key". */
  label: string
  /** Shown as the row's name instead of `label`. */
  title?: string
  /** Shown under the key field instead of the line about paying the provider. */
  keyHelp?: ReactNode
  /** Set for Kie and PiAPI: enables "Check" and the sign-up link. */
  provider?: KeyProvider
  /** A key check for a credential that is not a generation provider (OpenRouter). */
  checkKey?: () => Promise<KeyCheckResult>
  /** Called after the key is saved or removed. */
  onKeyChange?: () => void
  onStatusChange: (status: CredentialStatus) => void
}

type Check =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'result'; result: KeyCheckResult }
  | { kind: 'error' }

/** What the row is doing. The form is open while editing or saving; a failed
 * save returns to editing with the reason. */
type Mode =
  | { kind: 'view' }
  | { kind: 'editing'; error: string | null }
  | { kind: 'saving' }
  | { kind: 'removing' }

function formatBalance(result: KeyCheckResult): string | null {
  if (result.balance === undefined || result.balance === null) return null
  return `Balance: ${result.balance}${result.balance_unit ? ` ${result.balance_unit}` : ''}`
}

/** A provider's key: its status, Add or Replace, Check and Remove. The key
 * form and the check result open inside the row. */
export function ProviderKeyRow({ status, ...props }: Props) {
  if (status) return <LoadedKeyRow status={status} {...props} />
  return (
    <SettingsRow
      title={props.title ?? props.label}
      details={(
        <>
          <Skeleton className="h-5 w-32" />
          {props.provider && <ProviderSignUpLink provider={props.provider} />}
        </>
      )}
      control={<Skeleton className="h-8 w-20" />}
    />
  )
}

function LoadedKeyRow({
  status, label, title = label, keyHelp, provider, checkKey, onKeyChange, onStatusChange,
}: Props & { status: CredentialStatus }) {
  const runCheck = checkKey ?? (provider ? () => validateProviderKey(provider) : undefined)
  const inputId = useId()
  const helperId = useId()
  const [mode, setMode] = useState<Mode>({ kind: 'view' })
  const [draft, setDraft] = useState('')
  const [check, setCheck] = useState<Check>({ kind: 'idle' })
  // A check answers for the key that was saved when it started: saving or
  // removing a key makes a check still in flight stale, so its late answer is
  // dropped instead of showing "Valid" or a balance for a key that is gone.
  const [checkGate] = useState(createRequestGate)
  const inputRef = useRef<HTMLInputElement>(null)
  const actionRef = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)

  const formOpen = mode.kind === 'editing' || mode.kind === 'saving'
  const saving = mode.kind === 'saving'
  const removing = mode.kind === 'removing'
  const saveError = mode.kind === 'editing' ? mode.error : null

  useEffect(() => {
    if (formOpen) inputRef.current?.focus()
    else if (restoreFocus.current) {
      restoreFocus.current = false
      actionRef.current?.focus()
    }
  }, [formOpen, status.configured])

  useEffect(() => () => checkGate.invalidate(), [checkGate])

  const closeForm = () => {
    restoreFocus.current = true
    setMode({ kind: 'view' })
    setDraft('')
  }

  const forgetCheck = () => {
    checkGate.invalidate()
    setCheck({ kind: 'idle' })
  }

  const handleSave = async (event: FormEvent) => {
    event.preventDefault()
    if (!draft.trim() || mode.kind !== 'editing') return
    setMode({ kind: 'saving' })
    try {
      const next = await setCredential(status.name, draft)
      onStatusChange(next)
      forgetCheck()
      closeForm()
      if (provider) refreshProviderCatalog()
      onKeyChange?.()
      toast.success(`${label} key saved.`)
    } catch (err) {
      setMode({ kind: 'editing', error: errorMessage(err) })
    }
  }

  const handleRemove = async () => {
    if (mode.kind !== 'view') return
    setMode({ kind: 'removing' })
    try {
      await deleteCredential(status.name)
      onStatusChange({ ...status, configured: false, last4: null, updated_at: null })
      forgetCheck()
      if (provider) refreshProviderCatalog()
      onKeyChange?.()
      toast.success(`${label} key removed.`)
    } catch (err) {
      toast.error(`Could not remove the ${label} key: ${errorMessage(err)}`)
    } finally {
      setMode({ kind: 'view' })
    }
  }

  const handleCheck = async () => {
    if (!runCheck) return
    const token = checkGate.begin()
    setCheck({ kind: 'checking' })
    try {
      const result = await runCheck()
      if (checkGate.isCurrent(token)) setCheck({ kind: 'result', result })
    } catch {
      if (checkGate.isCurrent(token)) setCheck({ kind: 'error' })
    }
  }

  const onFormKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      closeForm()
    }
  }

  return (
    <SettingsRow
      title={title}
      help={status.configured ? (
        <>Key saved <span className="font-mono text-foreground">{maskedKey(status.last4)}</span></>
      ) : 'No key'}
      details={provider && <ProviderSignUpLink provider={provider} />}
      control={!formOpen && (
        <>
          {status.configured && runCheck && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void handleCheck()}
              disabled={check.kind === 'checking' || removing}
            >
              {check.kind === 'checking' ? 'Checking…' : 'Check'}
              {' '}<span className="sr-only">{label} key</span>
            </Button>
          )}
          <Button
            ref={actionRef}
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setMode({ kind: 'editing', error: null })}
            disabled={removing}
          >
            {status.configured ? 'Replace' : 'Add key'}
            {' '}<span className="sr-only">{status.configured ? `${label} key` : `for ${label}`}</span>
          </Button>
          {status.configured && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button type="button" size="sm" variant="ghost" className="text-destructive" disabled={removing}>
                  {removing ? 'Removing…' : 'Remove'}
                  {' '}<span className="sr-only">{label} key</span>
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Remove the {label} API key?</AlertDialogTitle>
                  <AlertDialogDescription>
                    The key is deleted from the computer running BlockFlow. Anything that needs it stops working
                    until you add a key again.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    className={buttonVariants({ variant: 'destructive' })}
                    onClick={() => void handleRemove()}
                  >
                    Remove key
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </>
      )}
    >
      {formOpen && (
        <form className="flex flex-col gap-4" onSubmit={handleSave} onKeyDown={onFormKeyDown} noValidate>
          <Field>
            <FieldLabel htmlFor={inputId}>
              {status.configured ? `New ${label} API key` : `${label} API key`}
            </FieldLabel>
            <Input
              ref={inputRef}
              id={inputId}
              type="password"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              aria-describedby={helperId}
              aria-invalid={saveError ? true : undefined}
              className="font-mono"
            />
            <FieldDescription id={helperId}>
              {keyHelp ?? (
                <>
                  You pay {label} directly. The key stays on the computer running BlockFlow and isn&apos;t shown again
                  after you save it.
                </>
              )}
            </FieldDescription>
            {saveError && <FieldError>{saveError}</FieldError>}
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" variant="outline" disabled={!draft.trim() || saving}>
              {saving ? 'Saving…' : 'Save key'}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={closeForm} disabled={saving}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {/* Always there, so a result is announced; out of the layout until there is one. */}
      {runCheck && (
        <div
          role="status"
          aria-live="polite"
          className={check.kind === 'idle' ? 'sr-only' : 'flex flex-col gap-1'}
        >
          <CheckOutcome check={check} label={label} />
        </div>
      )}
    </SettingsRow>
  )
}

function CheckOutcome({ check, label }: { check: Check; label: string }) {
  switch (check.kind) {
    case 'idle':
      return null
    case 'checking':
      return <SettingsHelp>Checking the {label} key…</SettingsHelp>
    case 'error':
      return (
        <Verdict variant="warning" name="Not checked">
          Could not check the key. Make sure BlockFlow is running, then try again.
        </Verdict>
      )
    case 'result': {
      const { result } = check
      if (!result.ok || result.valid === null) {
        return <Verdict variant="warning" name="Not checked">{result.message}</Verdict>
      }
      const balance = formatBalance(result)
      return (
        <>
          <Verdict variant={result.valid ? 'success' : 'error'} name={result.valid ? 'Valid' : 'Invalid'}>
            {result.message}
          </Verdict>
          {result.valid && balance && <SettingsHelp>{balance}</SettingsHelp>}
        </>
      )
    }
  }
}

export function Verdict({ variant, name, children }: {
  variant: 'success' | 'warning' | 'error'
  name: string
  children: ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <StatusBadge variant={variant}>{name}</StatusBadge>
      <SettingsHelp>{children}</SettingsHelp>
    </div>
  )
}
