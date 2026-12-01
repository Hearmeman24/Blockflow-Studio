/** A field's error, directly under it. Point the field's `aria-describedby` at `id`. */
export function FieldError({ id, message }: { id: string; message: string | null }) {
  if (!message) return null
  return <p id={id} role="alert" className="text-3xs text-destructive">{message}</p>
}
