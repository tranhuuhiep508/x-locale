import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api/client'
import type { StringEntry } from '@/lib/api/types'
import {
  PUBLISH_FINGERPRINT_MISMATCH,
  buildPublishPreview,
  classifyPublishRow,
  contentFieldChanges,
  hasPublishableChanges,
  isPublishFingerprintMismatch,
  previewCountLabel,
  publishConfirmRequest,
  reviewPublishSource,
  searchToBatchFilter,
} from './publish-preview'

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

function draft(overrides: Partial<StringEntry> = {}): StringEntry {
  return entry({
    state: 'draft', status: 'draft',
    published_at: null,
    published_key: null,
    published_source_text: null,
    translations: [
      {
        id: 't1',
        locale: 'en',
        value: 'Save',
        published_value: null,
        confidence: null,
        updated_at: '2026-01-01T00:00:00Z',
      },
    ],
    ...overrides,
  })
}

describe('classifyPublishRow', () => {
  it('shows field diffs for a released string with unpublished changes', () => {
    const row = classifyPublishRow(
      entry({
        state: 'changed',
        has_unpublished_changes: true,
        key: 'save.now',
        source_text: 'Lưu ngay',
        module_slug: 'common',
        published_module_slug: null,
        translations: [
          {
            id: 't1',
            locale: 'en',
            value: 'Save now',
            published_value: 'Save',
            confidence: null,
            updated_at: '2026-01-01T00:00:00Z',
          },
          {
            id: 't2',
            locale: 'ja',
            value: '保存',
            published_value: null,
            confidence: null,
            updated_at: '2026-01-01T00:00:00Z',
          },
        ],
      }),
    )
    expect(row.kind).toBe('update')
    expect(row.fields.map((field) => field.field)).toEqual(['key', 'module', 'source', 'en', 'ja'])
    expect(row.fields.find((field) => field.field === 'ja')).toMatchObject({
      working: '保存',
      published: null,
      firstPublish: true,
    })
    expect(row.fields.find((field) => field.field === 'en')).toMatchObject({
      working: 'Save now',
      published: 'Save',
      firstPublish: false,
    })
  })

  it('omits unchanged fields from content updates', () => {
    const fields = contentFieldChanges(
      entry({
        source_text: 'Lưu ngay',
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
      }),
    )
    expect(fields.map((field) => field.field)).toEqual(['source'])
  })

  it('labels empty published values as first publish', () => {
    const fields = contentFieldChanges(
      entry({
        translations: [
          {
            id: 't1',
            locale: 'en',
            value: 'Save',
            published_value: '',
            confidence: null,
            updated_at: '2026-01-01T00:00:00Z',
          },
        ],
      }),
    )
    expect(fields).toEqual([
      {
        field: 'en',
        label: 'EN',
        working: 'Save',
        published: null,
        firstPublish: true,
      },
    ])
  })

  it('coalesces blank translations on either side without trimming other content', () => {
    const base = entry().translations[0]
    const row = classifyPublishRow(entry({
      state: 'changed', has_unpublished_changes: true,
      source_text: 'Lưu ',
      translations: [
        { ...base, locale: 'de', value: ' \u0085 ', published_value: null },
        { ...base, locale: 'en', value: '', published_value: '\n' },
        { ...base, locale: 'fr', value: ' Save ', published_value: 'Save' },
        { ...base, locale: 'it', value: 'Salva', published_value: '  ' },
        { ...base, locale: 'ja', value: '  ', published_value: '保存' },
      ],
    }))
    expect(row.fields.map(({ field, working, published, firstPublish }) =>
      [field, working, published, firstPublish],
    )).toEqual([
      ['source', 'Lưu ', 'Lưu', false],
      ['fr', ' Save ', 'Save', false],
      ['it', 'Salva', null, true],
      ['ja', '', '保存', false],
    ])
  })

  it('previews an unpublished draft with edits against its historical snapshot', () => {
    const row = classifyPublishRow(entry({
      state: 'draft', status: 'draft', has_unpublished_changes: true, source_text: 'Lưu ngay',
    }))
    expect(row.kind).toBe('update')
    expect(row.fields).toMatchObject([{ field: 'source', published: 'Lưu', working: 'Lưu ngay' }])
  })

  it('treats pending delete as a removal without a content diff', () => {
    const row = classifyPublishRow(
      entry({
        state: 'deleting',
        pending_delete: true,
        has_unpublished_changes: true,
        source_text: 'Lưu ngay',
      }),
    )
    expect(row.kind).toBe('removal')
    expect(row.summary).toBe('will remove from public on publish')
    expect(row.fields).toEqual([])
  })

  it.each(['common', null])('identifies the public removal after a rename and move from %s', (slug) => {
    const row = classifyPublishRow(entry({
      state: 'deleting',
      pending_delete: true,
      key: 'save.now',
      module_slug: 'home',
      published_module_slug: slug,
    }))
    expect(row).toMatchObject({ kind: 'removal', key: 'save', moduleSlug: slug })
  })

  it('uses the public export fallback for an empty published key', () => {
    const row = classifyPublishRow(entry({
      state: 'deleting', pending_delete: true, key: 'replacement', published_key: '',
    }))
    expect(row.key).toBe('replacement')
  })

  it('describes a queued draft without claiming it is still public', () => {
    const row = classifyPublishRow(entry({
      state: 'deleting',
      status: 'draft',
      pending_delete: true,
      key: 'save.now',
      module_slug: 'home',
    }))
    expect(row).toMatchObject({
      kind: 'removal', key: 'save.now', moduleSlug: 'home', summary: 'will delete this draft on publish',
    })
  })

  it('shows never-published drafts as new with working values only', () => {
    const row = classifyPublishRow(
      draft({
        key: 'greet',
        source_text: 'Xin chào',
        module_slug: 'home',
        translations: [
          {
            id: 't1',
            locale: 'en',
            value: 'Hello',
            published_value: null,
            confidence: null,
            updated_at: '2026-01-01T00:00:00Z',
          },
          {
            id: 't2',
            locale: 'ja',
            value: '',
            published_value: null,
            confidence: null,
            updated_at: '2026-01-01T00:00:00Z',
          },
        ],
      }),
    )
    expect(row.kind).toBe('new')
    expect(row.summary).toBe('will appear on public')
    expect(row.fields.map((field) => field.field)).toEqual(['key', 'module', 'source', 'en'])
    expect(row.fields.every((field) => field.published === null && field.firstPublish)).toBe(true)
  })

  it('marks in-sync public strings as no-op', () => {
    const row = classifyPublishRow(entry())
    expect(row.kind).toBe('noop')
    expect(row.summary).toBe('Already in sync')
    expect(row.fields).toEqual([])
  })

  it('never treats soft-deleted rows as publishable', () => {
    const row = classifyPublishRow(
      entry({
        state: 'deleted',
        deleted_at: '2026-02-01T00:00:00Z',
        has_unpublished_changes: false,
        source_text: 'Lưu ngay',
      }),
    )
    expect(row.kind).toBe('noop')
    expect(row.summary).toBe('Soft-deleted — skipped')
  })

  it('treats unpublished in-sync strings as new to public', () => {
    const row = classifyPublishRow(entry({ state: 'draft', status: 'draft' }))
    expect(row.kind).toBe('new')
    expect(row.summary).toBe('will appear on public')
  })
})

describe('buildPublishPreview', () => {
  it('groups rows and counts publishable changes', () => {
    const preview = buildPublishPreview([
      draft({ id: 'new', key: 'hello' }),
      entry({
        id: 'upd',
        state: 'changed',
        key: 'save',
        source_text: 'Lưu ngay',
        has_unpublished_changes: true,
      }),
      entry({
        id: 'del',
        key: 'gone',
        state: 'deleting',
        pending_delete: true,
        has_unpublished_changes: true,
      }),
      entry({ id: 'ok', key: 'cancel', published_key: 'cancel', published_source_text: 'Lưu' }),
      entry({
        id: 'tomb',
        key: 'old',
        state: 'deleted',
        deleted_at: '2026-02-01T00:00:00Z',
      }),
    ])
    expect(preview.counts).toEqual({ new: 1, update: 1, removal: 1, noop: 2 })
    expect(preview.publishableIds).toEqual(['new', 'upd', 'del'])
    expect(hasPublishableChanges(preview)).toBe(true)
    expect(previewCountLabel(preview.counts)).toBe('1 update · 1 new · 1 removal')
  })

  it('returns an empty publishable set for in-sync and deleted rows', () => {
    const preview = buildPublishPreview([
      entry({ id: 'ok' }),
      entry({ id: 'tomb', state: 'deleted', deleted_at: '2026-02-01T00:00:00Z' }),
    ])
    expect(hasPublishableChanges(preview)).toBe(false)
    expect(previewCountLabel(preview.counts)).toBe('')
    expect(preview.publishableIds).toEqual([])
  })

  it('uses the example header shape for mixed counts', () => {
    expect(previewCountLabel({ update: 12, new: 3, removal: 1, noop: 4 })).toBe(
      '12 update · 3 new · 1 removal',
    )
  })
})

describe('searchToBatchFilter', () => {
  it('maps needs-publish search onto the batch filter', () => {
    expect(
      searchToBatchFilter({
        module: 'm1',
        unassigned_module: undefined,
        tag: 't1',
        untagged: undefined,
        q: 'save',
        missing_any: true,
        complete_locale: undefined,
        state: 'draft,changed,deleting',
        updated_within_days: 30,
      }),
    ).toEqual({
      module_id: 'm1',
      unassigned_module: undefined,
      tag_id: 't1',
      untagged: undefined,
      q: 'save',
      missing_locale: undefined,
      missing_any: true,
      complete_locale: undefined,
      state: 'draft,changed,deleting',
      max_confidence: undefined,
      batch_id: undefined,
      updated_within_days: 30,
    })
  })

  it('resolves period presets to since/until for batch filters', () => {
    const now = new Date('2026-03-08T12:00:00.000Z')
    vi.useFakeTimers()
    vi.setSystemTime(now)
    expect(
      searchToBatchFilter({
        period: '24h',
      }),
    ).toEqual({
      module_id: undefined,
      unassigned_module: undefined,
      tag_id: undefined,
      untagged: undefined,
      q: undefined,
      missing_locale: undefined,
      missing_any: undefined,
      complete_locale: undefined,
      state: undefined,
      max_confidence: undefined,
      batch_id: undefined,
      since: '2026-03-07T12:00:00.000Z',
      until: undefined,
      updated_within_days: undefined,
    })
    vi.useRealTimers()
  })
})

describe('reviewPublishSource', () => {
  it('uses on-page selection when present', () => {
    const selected = [entry({ id: 'save' })]
    const filter = searchToBatchFilter({ state: 'draft,changed,deleting' })
    expect(reviewPublishSource(selected, filter)).toEqual({ entries: selected })
  })

  it('falls back to the active filter when nothing on the page is selected', () => {
    const filter = searchToBatchFilter({ state: 'draft,changed,deleting', q: 'save' })
    expect(reviewPublishSource([], filter)).toEqual({ filter })
  })
})

describe('publish fingerprint', () => {
  it('sends one batch token with the publishable ids', () => {
    expect(publishConfirmRequest(['a', 'b'], 'fp-1')).toEqual({
      action: 'publish',
      string_ids: ['a', 'b'],
      fingerprint: 'fp-1',
    })
  })

  it('detects mismatch from the stable error code, not English', () => {
    const mismatch = new ApiError(409, 'anything', {
      detail: { code: PUBLISH_FINGERPRINT_MISMATCH },
    })
    expect(isPublishFingerprintMismatch(mismatch)).toBe(true)
    expect(
      isPublishFingerprintMismatch(
        new ApiError(409, 'publish_fingerprint_mismatch', { detail: 'publish_fingerprint_mismatch' }),
      ),
    ).toBe(false)
    expect(
      isPublishFingerprintMismatch(
        new ApiError(400, 'missing', { detail: { code: 'publish_fingerprint_required' } }),
      ),
    ).toBe(false)
    expect(isPublishFingerprintMismatch(new Error('publish_fingerprint_mismatch'))).toBe(false)
  })
})
