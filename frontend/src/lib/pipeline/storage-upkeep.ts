/**
 * Upkeep of the workspace kept in localStorage (tabs, pipelines, block settings,
 * pending jobs), so it survives a browser restart without growing forever.
 */

export const TABS_KEY = 'pipeline_tabs_v2'
export const PIPELINE_PREFIX = 'pipeline_v2_'
export const PIPELINE_RUNTIME_PREFIX = 'pipeline_runtime_v2_'

/** A block id as the app makes them (`block-<time>-<rand>`, flow imports add `-<index>`): no underscore. */
const BLOCK_KEY = /^block_(block-[A-Za-z0-9-]+)_/
const BLOCK_ID = /"(block-[A-Za-z0-9-]+)"/g

/**
 * Older builds kept the workspace in sessionStorage. Copy it over once, when
 * localStorage has no workspace yet, so the canvas open during the update is kept.
 */
export function moveSessionStorageOnce(): void {
  try {
    if (localStorage.getItem(TABS_KEY) !== null || sessionStorage.getItem(TABS_KEY) === null) return
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i)
      if (key !== null && localStorage.getItem(key) === null) localStorage.setItem(key, sessionStorage.getItem(key) ?? '')
    }
  } catch {
    // storage unavailable or full: start from what localStorage has
  }
}

/**
 * Remove the pipelines of tabs that no longer exist, and the keys of blocks that
 * no remaining pipeline holds (closed tabs and removed blocks leave them behind).
 * Removes nothing when a pipeline cannot be read.
 */
export function sweepOrphanKeys(tabIds: readonly string[]): void {
  try {
    const keys = Object.keys(localStorage)
    const tabs = new Set(tabIds)
    const live = new Set<string>()
    for (const id of tabIds) {
      const raw = localStorage.getItem(`${PIPELINE_PREFIX}${id}`)
      if (raw === null) continue
      JSON.parse(raw) // an unreadable pipeline stops the sweep
      for (const match of raw.matchAll(BLOCK_ID)) live.add(match[1])
    }
    for (const key of keys) {
      const tabId = key.startsWith(PIPELINE_RUNTIME_PREFIX) ? key.slice(PIPELINE_RUNTIME_PREFIX.length)
        : key.startsWith(PIPELINE_PREFIX) ? key.slice(PIPELINE_PREFIX.length) : null
      const blockId = BLOCK_KEY.exec(key)?.[1]
      if ((tabId !== null && !tabs.has(tabId)) || (blockId !== undefined && !live.has(blockId))) localStorage.removeItem(key)
    }
  } catch {
    // leave everything in place
  }
}

/**
 * At app load, before any pipeline mounts: `moveSessionStorageOnce`, then
 * `sweepOrphanKeys` against the stored tabs. Without a readable tab list, nothing is removed.
 */
export function tidyStoredWorkspace(): void {
  moveSessionStorageOnce()
  try {
    const tabs = (JSON.parse(localStorage.getItem(TABS_KEY) ?? 'null') as { tabs?: { id?: unknown }[] } | null)?.tabs
    const ids = Array.isArray(tabs) ? tabs.map((tab) => tab?.id).filter((id): id is string => typeof id === 'string') : []
    if (ids.length > 0) sweepOrphanKeys(ids)
  } catch {
    // unreadable tab list: keep everything
  }
}
