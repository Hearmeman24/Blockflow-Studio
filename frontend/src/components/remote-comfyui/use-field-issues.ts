'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

/** A text that changes whenever the field's value does, by field name. */
export type FieldValues = Readonly<Record<string, string>>

interface Issue {
  message: string
  /** The field's value when the request was sent. */
  value: string
}

/**
 * The backend's errors, by field. An error is about the value that was sent:
 * it goes for good as soon as the field changes, and an answer that comes
 * after the change is not shown.
 */
export function useFieldIssues(values: FieldValues) {
  const [issues, setIssues] = useState<Readonly<Record<string, Issue>>>({})
  const current = useRef(values)
  useEffect(() => {
    current.current = values
  })

  const kept = Object.entries(issues).filter(([field, issue]) => values[field] === issue.value)
  // Adjusted while rendering, so a dropped error can't return with the old value.
  if (kept.length !== Object.keys(issues).length) setIssues(Object.fromEntries(kept))

  /** Replace every error with those for `sent`, the values the request had. */
  const apply = useCallback((sent: FieldValues, messages: Readonly<Record<string, string>>) => {
    setIssues(Object.fromEntries(
      Object.entries(messages)
        .filter(([field]) => sent[field] !== undefined && sent[field] === current.current[field])
        .map(([field, message]) => [field, { message, value: sent[field] }]),
    ))
  }, [])

  const errorFor = (field: string): string | null => (
    Object.hasOwn(issues, field) && issues[field].value === values[field] ? issues[field].message : null
  )
  return { apply, errorFor }
}
