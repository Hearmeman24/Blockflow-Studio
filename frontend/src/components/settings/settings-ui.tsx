'use client'

/**
 * The pieces every Settings section is built from, on top of Field and Item:
 *
 *   SettingsSection   title, one-line help, then groups and panels
 *     SettingsGroup   a titled set of panels
 *       SettingsPanel the bordered card
 *         SettingsRow a setting: name and help on the left, control on the right
 *         SettingsSwitchRow a row whose control is a switch
 *
 * One type style per level, and gaps on the parent: a section adds no text
 * sizes, spacing or borders of its own.
 */
import { useId, type ComponentProps, type ReactNode } from 'react'

import { AlertPanel } from '@/components/alert-panel'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldTitle } from '@/components/ui/field'
import { Item, ItemActions, ItemContent } from '@/components/ui/item'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

/** Width of a Select in a row: the full row while rows stack, then one shared width. */
export const ROW_SELECT_WIDTH = 'w-full @md/field-group:w-40'

/** A setting's help, or any quieter line of text. Always a paragraph: text and inline elements only. */
export function SettingsHelp({ className, ...props }: ComponentProps<typeof FieldDescription>) {
  return <FieldDescription className={cn('max-w-prose', className)} {...props} />
}

interface HeadingProps {
  title: string
  help?: ReactNode
  children: ReactNode
}

export function SettingsSection({ title, help, children }: HeadingProps) {
  const titleId = useId()
  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-8">
      <div className="flex flex-col gap-1">
        <h2 id={titleId} className="text-xl font-semibold">{title}</h2>
        {help && <SettingsHelp>{help}</SettingsHelp>}
      </div>
      {children}
    </section>
  )
}

export function SettingsGroup({ title, help, children }: HeadingProps) {
  const titleId = useId()
  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h3 id={titleId} className="text-base font-semibold">{title}</h3>
        {help && <SettingsHelp>{help}</SettingsHelp>}
      </div>
      {children}
    </section>
  )
}

interface PanelProps extends ComponentProps<typeof FieldGroup> {
  /** Set while the rows show skeletons: what a screen reader says is loading. */
  loading?: string | false
}

/** The bordered card around rows. Rows follow its width (Field's "responsive"
 * layout), not the window's, so they stack wherever the panel is narrow. */
export function SettingsPanel({ loading, className, children, ...props }: PanelProps) {
  return (
    <FieldGroup
      aria-busy={loading ? true : undefined}
      className={cn('gap-0 rounded-lg border bg-card', className)}
      {...props}
    >
      {loading && <span className="sr-only">{loading}</span>}
      {children}
    </FieldGroup>
  )
}

interface RowProps extends Omit<ComponentProps<typeof Item>, 'title' | 'variant' | 'size' | 'asChild'> {
  /** The setting's name. Without it the row holds only `children` (a form's buttons, say). */
  title?: ReactNode
  titleId?: string
  /** Id of the one control the name labels. Without it the name labels the row as a group. */
  htmlFor?: string
  help?: ReactNode
  /** Give it to the control's `aria-describedby`. */
  helpId?: string
  /** More under the help, such as a link or a progress bar. */
  details?: ReactNode
  control?: ReactNode
  /** Keep the control beside the name even where rows stack (switches). */
  inline?: boolean
  /** Full width, under the name and the control: a long field, a form, a message. */
  children?: ReactNode
}

export function SettingsRow({
  title, titleId, htmlFor, help, helpId, details, control, inline = false, children, ...props
}: RowProps) {
  const ownId = useId()
  const nameId = titleId ?? ownId
  const group = title && !htmlFor ? { role: 'group', 'aria-labelledby': nameId } : undefined
  return (
    <Item variant="row" {...group} {...props}>
      {title && (
        <Field role={undefined} orientation={inline ? 'horizontal' : 'responsive'}>
          <ItemContent className="min-w-0 gap-1.5">
            {htmlFor
              ? <FieldLabel id={nameId} htmlFor={htmlFor}>{title}</FieldLabel>
              : <FieldTitle id={nameId} className="flex-wrap">{title}</FieldTitle>}
            {help && <SettingsHelp id={helpId} className="break-words">{help}</SettingsHelp>}
            {details}
          </ItemContent>
          {control && <ItemActions className="shrink-0 flex-wrap">{control}</ItemActions>}
        </Field>
      )}
      {children}
    </Item>
  )
}

interface SwitchRowProps extends Omit<RowProps, 'title' | 'titleId' | 'htmlFor' | 'helpId' | 'control' | 'inline'> {
  title: string
  /** Shown before the switch and read as part of its description. */
  hint?: ReactNode
  checked: boolean
  disabled?: boolean
  onCheckedChange: (checked: boolean) => void
}

export function SettingsSwitchRow({
  title, help, hint, checked, disabled, onCheckedChange, ...props
}: SwitchRowProps) {
  const id = useId()
  const helpId = `${id}-help`
  const hintId = `${id}-hint`
  const describedBy = [help ? helpId : null, hint ? hintId : null].filter(Boolean).join(' ') || undefined
  return (
    <SettingsRow
      title={title}
      htmlFor={id}
      help={help}
      helpId={helpId}
      inline
      control={(
        <>
          {hint && <span id={hintId}>{hint}</span>}
          <Switch
            id={id}
            checked={checked}
            disabled={disabled}
            onCheckedChange={onCheckedChange}
            aria-describedby={describedBy}
            // A 24px target around the 18px switch.
            className="relative after:absolute after:-inset-1"
          />
        </>
      )}
      {...props}
    />
  )
}

/** A failed read: what could not be loaded, the cause, and Retry. */
export function SettingsLoadError({ title, message, onRetry }: {
  title: string
  message: string
  onRetry: () => void
}) {
  return (
    <AlertPanel variant="error" title={title} className="text-sm">
      <div className="flex flex-col items-start gap-2">
        <p className="break-words">{message}</p>
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>Retry</Button>
      </div>
    </AlertPanel>
  )
}
