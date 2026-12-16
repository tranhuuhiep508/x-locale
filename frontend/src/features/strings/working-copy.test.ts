import { describe, expect, it } from 'vitest'
import type { StringEntry } from '../../lib/api/types'
import {
  canDiscardWorkingCopy,
  fieldChanged,
  isReleased,
  releaseRowClassName,
} from './working-copy'

function entry(overrides: Partial<StringEntry> = {}): StringEntry {
  return {
    id: '1',
    key: 'save',
    source_text: 'Lưu',
    description: null,
    state: 'published',
    status: 'public',
    pending_delete: false,
    deleted_at: null,
    has_unpublished_changes: false,
    published_at: '2026-01-01T00:00:00Z',
    published_key: 'save',
    published_source_text: 'Lưu',
    published_module_id: null,
    published_module_slug: null,
    module_id: null,
    module_slug: null,
    tags: [],
    created_at: '2026-01-01T00:00:00Z',
    created_by_type: null,
    created_by_label: null,
    updated_at: '2026-01-01T00:00:00Z',
    updated_by_type: null,
    updated_by_label: null,
    translations: [
      {
        id: 't1',
        locale: 'en',
        value: 'Save',
        published_value: 'Save',
        confidence: null,
        updated_at: '2026-01-01T00:00:00Z',
      },
    ],
    ...overrides,
  }
}

describe('fieldChanged', () => {
  it('ignores drafts that were never published', () => {
    expect(fieldChanged('Hello', null, false)).toBe(false)
  })

  it('detects working copy drift after publish', () => {
    expect(fieldChanged('Save now', 'Save', true)).toBe(true)
    expect(fieldChanged('Save', 'Save', true)).toBe(false)
    expect(fieldChanged('  ', '', true)).toBe(true)
  })
})

describe('isReleased', () => {
  it('treats a published key as released', () => {
    expect(isReleased(entry({ published_at: null, published_key: 'save' }))).toBe(true)
    expect(
      isReleased(
        entry({
          state: 'draft', status: 'draft',
          published_at: null,
          published_key: null,
          published_source_text: null,
        }),
      ),
    ).toBe(false)
  })
})

describe('canDiscardWorkingCopy', () => {
  it('allows discard for published strings with unpublished edits', () => {
    expect(
      canDiscardWorkingCopy(entry({ state: 'changed', has_unpublished_changes: true, source_text: 'Lưu 2' })),
    ).toBe(true)
  })

  it('allows discard for pending delete', () => {
    expect(
      canDiscardWorkingCopy(entry({ state: 'deleting', pending_delete: true, has_unpublished_changes: true })),
    ).toBe(true)
  })

  it('blocks discard for tombstones and never-published drafts', () => {
    expect(canDiscardWorkingCopy(entry({ state: 'deleted', deleted_at: '2026-02-01T00:00:00Z' }))).toBe(false)
    expect(
      canDiscardWorkingCopy(
        entry({
          state: 'draft', status: 'draft',
          published_at: null,
          published_key: null,
          has_unpublished_changes: false,
        }),
      ),
    ).toBe(false)
  })
})

describe('releaseRowClassName', () => {
  it('highlights changed and deleting rows', () => {
    expect(releaseRowClassName('changed')).toContain('public-foreground')
    expect(releaseRowClassName('deleting')).toContain('destructive')
    expect(releaseRowClassName('draft')).toBeUndefined()
  })
})
