'use client'

/**
 * What stops this block from running, in its body (errors that block a run
 * stay in the body; warnings go to the header). Nothing while there are none.
 */
import { AlertPanel } from '@/components/alert-panel'

export function RunIssues({ issues }: { issues: readonly string[] }) {
  if (issues.length === 0) return null
  return (
    <AlertPanel variant="error" title="Fix before running">
      <ul className="list-disc space-y-0.5 pl-4">
        {issues.map((message, i) => <li key={i}>{message}</li>)}
      </ul>
    </AlertPanel>
  )
}
