import { differs, isReleased } from '@/features/strings/working-copy'
import { ApiError } from '@/lib/api/client'
import type {
  BatchFilter,
  BatchRequest,
  PublishPreviewRequest,
  StringEntry,
} from '@/lib/api/types'
import type { StringsSearch } from '@/lib/schemas'
import { resolveStringTimeForApi } from '@/lib/time-range'

export type PublishKind = 'new' | 'update' | 'removal' | 'noop'

export type PublishFieldChange = {
  field: string
  label: string
  working: string
  published: string | null
  firstPublish: boolean
}

export type PublishPreviewRow = {
  id: string
  key: string
  moduleSlug: string | null
  kind: PublishKind
  summary: string
  fields: PublishFieldChange[]
}

export type PublishPreviewCounts = {
  new: number
  update: number
  removal: number
  noop: number
}

export type PublishPreview = {
  newRows: PublishPreviewRow[]
  updates: PublishPreviewRow[]
  removals: PublishPreviewRow[]
  noops: PublishPreviewRow[]
  counts: PublishPreviewCounts
  publishableIds: string[]
}

export const PUBLISH_KIND_ORDER: PublishKind[] = ['new', 'update', 'removal', 'noop']

export const PUBLISH_PREVIEW_PAGE_SIZE = 50

export const PUBLISH_FINGERPRINT_MISMATCH = 'publish_fingerprint_mismatch'

export const PUBLISH_SECTION_LABEL: Record<PublishKind, string> = {
  new: 'New to public',
  update: 'Content updates',
  removal: 'Removals',
  noop: 'No-op',
}

function norm(value: string | null | undefined): string {
  return value ?? ''
}

function isEmptyPublished(value: string | null | undefined): boolean {
  return value == null || value === ''
}

function fieldChange(
  field: string,
  label: string,
  working: string,
  published: string | null | undefined,
): PublishFieldChange | null {
  if (!differs(working, published)) return null
  const emptyPublished = isEmptyPublished(published)
  return {
    field,
    label,
    working,
    published: emptyPublished ? null : (published ?? ''),
    firstPublish: emptyPublished,
  }
}

function localeLabel(locale: string): string {
  return locale.toUpperCase()
}

function sortedTranslations(entry: StringEntry) {
  return [...entry.translations].sort((a, b) => a.locale.localeCompare(b.locale))
}

export function contentFieldChanges(entry: StringEntry): PublishFieldChange[] {
  const fields: PublishFieldChange[] = []
  const keyChange = fieldChange('key', 'Key', entry.key, entry.published_key)
  if (keyChange) fields.push(keyChange)
  const moduleChange = fieldChange(
    'module',
    'Module',
    entry.module_slug ?? '',
    entry.published_module_slug ?? '',
  )
  if (moduleChange) fields.push(moduleChange)
  const sourceChange = fieldChange(
    'source',
    'Source',
    entry.source_text,
    entry.published_source_text,
  )
  if (sourceChange) fields.push(sourceChange)
  for (const translation of sortedTranslations(entry)) {
    const change = fieldChange(
      translation.locale,
      localeLabel(translation.locale),
      translation.value ?? '',
      translation.published_value,
    )
    if (change) fields.push(change)
  }
  return fields
}

function workingOnlyFields(entry: StringEntry): PublishFieldChange[] {
  const fields: PublishFieldChange[] = [
    {
      field: 'key',
      label: 'Key',
      working: entry.key,
      published: null,
      firstPublish: true,
    },
  ]
  if (entry.module_slug) {
    fields.push({
      field: 'module',
      label: 'Module',
      working: entry.module_slug,
      published: null,
      firstPublish: true,
    })
  }
  fields.push({
    field: 'source',
    label: 'Source',
    working: entry.source_text,
    published: null,
    firstPublish: true,
  })
  for (const translation of sortedTranslations(entry)) {
    if (!norm(translation.value).trim()) continue
    fields.push({
      field: translation.locale,
      label: localeLabel(translation.locale),
      working: translation.value,
      published: null,
      firstPublish: true,
    })
  }
  return fields
}

export function classifyPublishRow(entry: StringEntry): PublishPreviewRow {
  if (entry.deleted_at) {
    return {
      id: entry.id,
      key: entry.key,
      moduleSlug: entry.module_slug,
      kind: 'noop',
      summary: 'Soft-deleted — skipped',
      fields: [],
    }
  }
  if (entry.pending_delete) {
    return {
      id: entry.id,
      key: entry.key,
      moduleSlug: entry.module_slug,
      kind: 'removal',
      summary: 'will remove from public on publish',
      fields: [],
    }
  }
  if (!isReleased(entry)) {
    return {
      id: entry.id,
      key: entry.key,
      moduleSlug: entry.module_slug,
      kind: 'new',
      summary: 'will appear on public',
      fields: workingOnlyFields(entry),
    }
  }
  const fields = contentFieldChanges(entry)
  if (fields.length > 0) {
    return {
      id: entry.id,
      key: entry.key,
      moduleSlug: entry.module_slug,
      kind: 'update',
      summary: 'will update public',
      fields,
    }
  }
  if (entry.status !== 'public') {
    return {
      id: entry.id,
      key: entry.key,
      moduleSlug: entry.module_slug,
      kind: 'new',
      summary: 'will appear on public',
      fields: workingOnlyFields(entry),
    }
  }
  return {
    id: entry.id,
    key: entry.key,
    moduleSlug: entry.module_slug,
    kind: 'noop',
    summary: 'Already in sync',
    fields: [],
  }
}

function byKey(a: PublishPreviewRow, b: PublishPreviewRow): number {
  return a.key.localeCompare(b.key) || a.id.localeCompare(b.id)
}

export function buildPublishPreview(entries: StringEntry[]): PublishPreview {
  const newRows: PublishPreviewRow[] = []
  const updates: PublishPreviewRow[] = []
  const removals: PublishPreviewRow[] = []
  const noops: PublishPreviewRow[] = []

  for (const entry of entries) {
    const row = classifyPublishRow(entry)
    if (row.kind === 'new') newRows.push(row)
    else if (row.kind === 'update') updates.push(row)
    else if (row.kind === 'removal') removals.push(row)
    else noops.push(row)
  }

  newRows.sort(byKey)
  updates.sort(byKey)
  removals.sort(byKey)
  noops.sort(byKey)

  const publishableIds = [...newRows, ...updates, ...removals].map((row) => row.id)
  return {
    newRows,
    updates,
    removals,
    noops,
    counts: {
      new: newRows.length,
      update: updates.length,
      removal: removals.length,
      noop: noops.length,
    },
    publishableIds,
  }
}

export function previewCountLabel(counts: PublishPreviewCounts): string {
  const parts: string[] = []
  if (counts.update) parts.push(`${counts.update} update`)
  if (counts.new) parts.push(`${counts.new} new`)
  if (counts.removal) parts.push(`${counts.removal} removal`)
  return parts.join(' · ')
}

export function countPublishableChanges(counts: PublishPreviewCounts): number {
  return counts.new + counts.update + counts.removal
}

export function hasPublishableChanges(preview: PublishPreview): boolean {
  return preview.publishableIds.length > 0
}

export type PublishPreviewScope = Pick<PublishPreviewRequest, 'string_ids' | 'filter'>

export function publishConfirmRequest(
  target: string[] | PublishPreviewScope,
  fingerprint: string,
): BatchRequest {
  if (Array.isArray(target)) {
    return { action: 'publish', string_ids: target, fingerprint }
  }
  return {
    action: 'publish',
    ...(target.string_ids ? { string_ids: target.string_ids } : {}),
    ...(target.filter ? { filter: target.filter } : {}),
    fingerprint,
  }
}

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined
  const detail = (error.body as { detail?: unknown } | undefined)?.detail
  if (detail && typeof detail === 'object' && detail !== null && 'code' in detail) {
    const code = (detail as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

export function isPublishFingerprintMismatch(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    errorCode(error) === PUBLISH_FINGERPRINT_MISMATCH
  )
}

export function rowsForKind(preview: PublishPreview, kind: PublishKind): PublishPreviewRow[] {
  if (kind === 'new') return preview.newRows
  if (kind === 'update') return preview.updates
  if (kind === 'removal') return preview.removals
  return preview.noops
}

export function searchToBatchFilter(
  search: Pick<
    StringsSearch,
    | 'module'
    | 'unassigned_module'
    | 'tag'
    | 'untagged'
    | 'q'
    | 'missing_locale'
    | 'missing_any'
    | 'complete_locale'
    | 'status'
    | 'pending_delete'
    | 'never_published'
    | 'has_unpublished_changes'
    | 'deleted'
    | 'max_confidence'
    | 'batch_id'
    | 'updated_within_days'
    | 'period'
    | 'since'
    | 'until'
  >,
): BatchFilter {
  const time = resolveStringTimeForApi(search)
  return {
    module_id: search.module,
    unassigned_module: search.unassigned_module,
    tag_id: search.tag,
    untagged: search.untagged,
    q: search.q,
    missing_locale: search.missing_locale,
    missing_any: search.missing_any,
    complete_locale: search.complete_locale,
    status: search.status,
    pending_delete: search.pending_delete,
    never_published: search.never_published,
    has_unpublished_changes: search.has_unpublished_changes,
    deleted: search.deleted,
    max_confidence: search.max_confidence,
    batch_id: search.batch_id,
    since: time.since,
    until: time.until,
    updated_within_days: time.updated_within_days,
  }
}

export function reviewPublishSource(
  selectedOnPage: StringEntry[],
  filter: BatchFilter,
): { entries: StringEntry[] } | { filter: BatchFilter } {
  if (selectedOnPage.length > 0) return { entries: selectedOnPage }
  return { filter }
}

/** Use the structured key for publication and full-state Undo collision errors. */
export function publicationErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    const detail = (error.body as { detail?: { code?: string; key?: string } })?.detail
    if (detail?.code === 'published_key_conflict' && typeof detail.key === 'string') {
      return `Key '${detail.key}' is already in the public export. Rename it, or publish the other string's removal, before publishing.`
    }
  }
  return error instanceof Error ? error.message : fallback
}
