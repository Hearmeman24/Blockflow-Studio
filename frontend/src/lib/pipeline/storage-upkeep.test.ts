import { beforeEach, describe, expect, test } from 'vitest'
import { moveSessionStorageOnce, sweepOrphanKeys, tidyStoredWorkspace } from './storage-upkeep'

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

describe('moveSessionStorageOnce', () => {
  test('copies a workspace kept in sessionStorage by an older build, once', () => {
    sessionStorage.setItem('pipeline_tabs_v2', '{"tabs":[]}')
    sessionStorage.setItem('block_block-1-ab_prompt', '"a fox"')
    moveSessionStorageOnce()
    expect(localStorage.getItem('pipeline_tabs_v2')).toBe('{"tabs":[]}')
    expect(localStorage.getItem('block_block-1-ab_prompt')).toBe('"a fox"')
    localStorage.setItem('block_block-1-ab_prompt', '"edited"')
    moveSessionStorageOnce()
    expect(localStorage.getItem('block_block-1-ab_prompt')).toBe('"edited"')
  })

  test('never overwrites a workspace already in localStorage', () => {
    localStorage.setItem('pipeline_tabs_v2', 'local')
    sessionStorage.setItem('pipeline_tabs_v2', 'session')
    sessionStorage.setItem('block_block-1-ab_prompt', '"old"')
    moveSessionStorageOnce()
    expect(localStorage.getItem('pipeline_tabs_v2')).toBe('local')
    expect(localStorage.getItem('block_block-1-ab_prompt')).toBeNull()
  })
})

describe('sweepOrphanKeys', () => {
  const pipeline = (ids: string[]) => JSON.stringify({ id: 'default', blocks: ids.map((id) => ({ id, type: 'x' })) })

  test('removes keys of blocks and tabs no stored pipeline has, and keeps the rest', () => {
    localStorage.setItem('pipeline_v2_tab-1', pipeline(['block-1-aa']))
    localStorage.setItem('pipeline_runtime_v2_tab-1', '{}')
    localStorage.setItem('pipeline_v2_tab-gone', pipeline(['block-2-bb']))
    localStorage.setItem('pipeline_runtime_v2_tab-gone', '{}')
    localStorage.setItem('block_block-1-aa_prompt', '"keep"')
    localStorage.setItem('block_block-1-aa_pending_jobs_v1', '{}')
    localStorage.setItem('block_block-2-bb_prompt', '"orphan"')
    localStorage.setItem('block_block-3-0-cc_params', '"orphan"')
    localStorage.setItem('block_layout_mode', 'full')
    localStorage.setItem('unrelated', '1')

    sweepOrphanKeys(['tab-1'])

    expect(Object.keys(localStorage).sort()).toEqual([
      'block_block-1-aa_pending_jobs_v1', 'block_block-1-aa_prompt', 'block_layout_mode',
      'pipeline_runtime_v2_tab-1', 'pipeline_v2_tab-1', 'unrelated',
    ])
  })

  test('finds blocks on a branch', () => {
    localStorage.setItem('pipeline_v2_tab-1', JSON.stringify({ id: 'default', blocks: [
      { id: 'block-1-aa', type: 'x', branches: [[{ id: 'block-9-zz', type: 'x' }]] },
    ] }))
    localStorage.setItem('block_block-9-zz_prompt', '"keep"')
    sweepOrphanKeys(['tab-1'])
    expect(localStorage.getItem('block_block-9-zz_prompt')).toBe('"keep"')
  })

  test('removes nothing when a pipeline cannot be read', () => {
    localStorage.setItem('pipeline_v2_tab-1', '{not json')
    localStorage.setItem('block_block-1-aa_prompt', '"keep"')
    sweepOrphanKeys(['tab-1'])
    expect(localStorage.getItem('block_block-1-aa_prompt')).toBe('"keep"')
  })
})

describe('tidyStoredWorkspace', () => {
  test('sweeps against the stored tab list after the copy', () => {
    sessionStorage.setItem('pipeline_tabs_v2', JSON.stringify({ tabs: [{ id: 'tab-1', label: 'A' }], activeTabId: 'tab-1' }))
    sessionStorage.setItem('pipeline_v2_tab-1', JSON.stringify({ id: 'default', blocks: [{ id: 'block-1-aa', type: 'x' }] }))
    sessionStorage.setItem('block_block-1-aa_prompt', '"keep"')
    sessionStorage.setItem('block_block-2-bb_prompt', '"orphan"')
    tidyStoredWorkspace()
    expect(localStorage.getItem('block_block-1-aa_prompt')).toBe('"keep"')
    expect(localStorage.getItem('block_block-2-bb_prompt')).toBeNull()
  })

  test('removes nothing without a stored tab list', () => {
    localStorage.setItem('block_block-2-bb_prompt', '"kept"')
    tidyStoredWorkspace()
    expect(localStorage.getItem('block_block-2-bb_prompt')).toBe('"kept"')
  })
})
