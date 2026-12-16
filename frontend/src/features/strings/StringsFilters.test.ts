import { describe, expect, it } from 'vitest'
import { stringsSearchSchema, type StringsSearch } from '@/lib/schemas'
import {
  hasActiveStringFilters,
  moduleFilterUpdates,
  tagFilterUpdates,
  translationFilterUpdates,
} from './StringsFilters'

describe('advanced string filter URL state', () => {
  it('gives period precedence over custom time range query parameters', () => {
    expect(
      stringsSearchSchema.parse({
        period: '7d',
        since: '2026-01-01T00:00:00.000Z',
        until: '2026-01-02T00:00:00.000Z',
      }),
    ).toMatchObject({
      period: '7d',
      since: undefined,
      until: undefined,
    })
  })

  it('parses boolean and rolling-window query parameters', () => {
    expect(
      stringsSearchSchema.parse({
        unassigned_module: 'true',
        untagged: true,
        missing_any: 'true',
        never_published: 'false',
        complete_locale: 'fr',
        updated_within_days: '30',
      }),
    ).toMatchObject({
      unassigned_module: true,
      untagged: true,
      missing_any: true,
      complete_locale: 'fr',
      updated_within_days: 30,
    })
  })

  it('rejects unsupported update windows', () => {
    expect(() => stringsSearchSchema.parse({ updated_within_days: '14' })).toThrow()
  })

  it.each<Partial<StringsSearch>>([
    { unassigned_module: true },
    { untagged: true },
    { missing_any: true },
    { complete_locale: 'en' },
    { state: 'draft,deleted' },
    { updated_within_days: 7 },
    { period: '24h' },
    { since: '2026-01-01' },
  ])('detects an active advanced filter: %o', (search) => {
    expect(hasActiveStringFilters(search)).toBe(true)
  })
})

describe('advanced string filter updates', () => {
  it.each([
    [{ status: 'draft' }, 'draft'],
    [{ status: 'public' }, 'published,changed,deleting'],
    [{ status: 'public', has_unpublished_changes: true }, 'changed,deleting'],
    [{ status: 'public', has_unpublished_changes: false }, 'published'],
    [{ status: 'public', pending_delete: false }, 'published,changed'],
    [{ has_unpublished_changes: true, pending_delete: false }, 'draft,changed'],
    [{ pending_delete: 'false' }, 'draft,published,changed'],
    [{ never_published: 'true' }, 'draft'],
    [{ pending_delete: true }, 'deleting'],
    [{ status: 'public', pending_delete: true }, 'deleting'],
    [{ status: 'draft', pending_delete: false }, 'draft'],
    [{ has_unpublished_changes: 'true' }, 'draft,changed,deleting'],
    [{ deleted: 'true', status: 'public' }, 'deleted'],
    [{ state: 'changed', deleted: true }, 'changed'],
    [{ state: 'deleted,changed,draft,changed' }, 'draft,changed,deleted'],
    [{ state: 'deleted,draft,published,deleting,changed' }, 'draft,published,changed,deleting,deleted'],
  ] as const)('normalizes %j into a single state parameter', (input, state) => {
    expect(stringsSearchSchema.parse(input)).toEqual({ state })
  })

  it('keeps legacy batch bookmarks restricted to live rows when deleted is false', () => {
    const batch_id = 'b1ff6163-59fc-4be1-9927-0df5bd96611b'
    expect(stringsSearchSchema.parse({ batch_id, deleted: 'false' })).toEqual({
      batch_id, state: 'draft,published,changed,deleting',
    })
    expect(stringsSearchSchema.parse({ batch_id, pending_delete: false })).toEqual({
      batch_id, state: 'draft,published,changed,deleted',
    })
    expect(stringsSearchSchema.parse({ batch_id })).toEqual({ batch_id })
  })

  it.each([
    { status: 'draft', pending_delete: true },
    { status: 'public', never_published: true },
    { pending_delete: true, has_unpublished_changes: false },
    { pending_delete: true, never_published: true },
    { deleted: true, pending_delete: true },
    { deleted: true, has_unpublished_changes: true },
    { never_published: true, has_unpublished_changes: true },
  ])('rejects incompatible legacy filters without broadening the review: %j', (input) => {
    expect(stringsSearchSchema.safeParse(input).success).toBe(false)
  })

  it.each(['', 'unknown', 'draft,,deleted', 'changed,public', 'draft,'])(
    'rejects malformed status filters without broadening the scope: %s',
    (state) => expect(stringsSearchSchema.safeParse({ state }).success).toBe(false),
  )

  it('maps organization sentinels without leaking them as ids', () => {
    expect(moduleFilterUpdates('unassigned')).toEqual({
      module: undefined,
      unassigned_module: true,
    })
    expect(moduleFilterUpdates('module-id')).toEqual({
      module: 'module-id',
      unassigned_module: undefined,
    })
    expect(tagFilterUpdates('untagged')).toEqual({ tag: undefined, untagged: true })
    expect(tagFilterUpdates('all')).toEqual({ tag: undefined, untagged: undefined })
  })

  it('keeps translation coverage choices mutually exclusive and clearable', () => {
    expect(translationFilterUpdates('missing:any')).toEqual({
      missing_any: true,
      missing_locale: undefined,
      complete_locale: undefined,
    })
    expect(translationFilterUpdates('complete:fr')).toEqual({
      missing_any: undefined,
      missing_locale: undefined,
      complete_locale: 'fr',
    })
    expect(translationFilterUpdates('all')).toEqual({
      missing_any: undefined,
      missing_locale: undefined,
      complete_locale: undefined,
    })
  })
})
