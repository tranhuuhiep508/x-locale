import { z } from 'zod'
import { isPublishableState, STRING_STATES } from '@/features/strings/lifecycle'
import { normalizeTimeSearch } from '@/lib/time-range'
import {
  CATALOG_SORT_FIELDS,
  parseCatalogSortField,
  parseCatalogSortOrder,
} from '@/features/strings/catalog-sort'

const booleanSearchParam = z
  .union([z.boolean(), z.literal('true'), z.literal('false')])
  .optional()
  .transform((v) => (v === undefined ? undefined : v === true || v === 'true'))

export const stringsSearchSchema = z.object({
  module: z.string().optional(),
  unassigned_module: booleanSearchParam,
  tag: z.string().optional(),
  untagged: booleanSearchParam,
  q: z.string().optional(),
  saved_string: z.string().uuid().optional(),
  missing_locale: z.string().optional(),
  missing_any: booleanSearchParam,
  complete_locale: z.string().optional(),
  state: z.string()
    .transform((value) => value.split(','))
    .pipe(z.array(z.enum(STRING_STATES)))
    .transform((states) => STRING_STATES.filter((state) => states.includes(state)).join(','))
    .optional(),
  // Older catalog bookmarks used overlapping flags. Strip them after conversion.
  status: z.enum(['draft', 'public']).optional(),
  has_unpublished_changes: booleanSearchParam,
  pending_delete: booleanSearchParam,
  never_published: booleanSearchParam,
  deleted: booleanSearchParam,
  max_confidence: z.coerce.number().int().min(0).max(100).optional(),
  batch_id: z.string().uuid().optional(),
  batch_kind: z.string().optional(),
  updated_within_days: z.preprocess(
    (value) => (typeof value === 'string' ? Number(value) : value),
    z.union([z.literal(7), z.literal(30)]).optional(),
  ),
  period: z.string().optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  page: z.coerce.number().int().min(1).optional(),
  page_size: z.coerce.number().int().min(1).max(100).optional(),
  sort: z.preprocess(parseCatalogSortField, z.enum(CATALOG_SORT_FIELDS).optional()),
  order: z.preprocess(parseCatalogSortOrder, z.enum(['asc', 'desc']).optional()),
}).refine((s) => {
  // Canonical links and saved-string links ignore stale legacy criteria.
  if (s.state !== undefined || s.saved_string) return true
  if (s.never_published && (s.status === 'public' || s.pending_delete || s.has_unpublished_changes)) return false
  if (s.deleted && (s.pending_delete || s.has_unpublished_changes)) return false
  // Deleting includes public removals, so it cannot represent only queued drafts.
  return !(s.pending_delete && (s.status === 'draft' || s.has_unpublished_changes === false))
}, 'Conflicting status filters').transform(({
  status, deleted, pending_delete, never_published, has_unpublished_changes, ...search
}) => {
  if (search.state === undefined) {
    if (deleted) search.state = 'deleted'
    else if (pending_delete) search.state = 'deleting'
    else if (never_published || status === 'draft') search.state = 'draft'
    else if (
      status === 'public' ||
      has_unpublished_changes !== undefined ||
      pending_delete === false ||
      (search.batch_id && deleted === false)
    ) {
      // Intersect old constraints so a public-only review never picks up drafts.
      search.state = STRING_STATES.filter((state) => {
        if (state === 'deleted') {
          return Boolean(search.batch_id) && deleted !== false && !status && !has_unpublished_changes
        }
        if (state === 'draft') return status !== 'public'
        if (state === 'deleting' && pending_delete === false) return false
        return has_unpublished_changes === undefined || isPublishableState(state) === has_unpublished_changes
      }).join(',')
    }
  }
  return normalizeTimeSearch(search)
})

export type StringsSearch = z.infer<typeof stringsSearchSchema>

// Resolved defaults (use these in components)
export function resolveStringsSearch(s: StringsSearch): StringsSearch & { page: number; page_size: number } {
  const { saved_string, q, sort, order, page_size = 20 } = s
  if (saved_string) return { saved_string, q, sort, order, page: 1, page_size }
  return { ...s, page: s.page ?? 1, page_size }
}

export const activitySearchSchema = z.object({
  page: z.coerce.number().int().min(1).optional(),
  page_size: z.coerce.number().int().min(1).max(50).optional(),
  event_type: z.string().optional(),
  actor: z.string().optional(),
  locale: z.string().optional(),
  period: z.string().optional(),
  since: z.string().optional(),
  until: z.string().optional(),
}).transform(normalizeTimeSearch)

export type ActivitySearch = z.infer<typeof activitySearchSchema>

const translationContextSchema = z.string()
  .max(500, 'Translation context must be 500 characters or fewer')
  .nullable()
  .optional()
  .transform((value) => value === undefined ? undefined : value?.trim() || null)

export const projectCreateSchema = z.object({
  name: z.string().min(1, 'Name is required').max(255),
  slug: z.string().max(128).optional(),
  base_language: z.string().default('en'),
  target_languages: z.array(z.string()).min(1, 'Select at least one target language'),
  layout: z.enum(['flat', 'modular']).default('flat'),
  allow_duplicate_keys: z.boolean().optional(),
  translation_context: translationContextSchema,
})

export type ProjectCreateForm = z.infer<typeof projectCreateSchema>

export const projectSettingsSchema = z.object({
  name: z.string().min(1, 'Name is required').max(255),
  base_language: z.string(),
  target_languages: z.array(z.string()),
  layout: z.enum(['flat', 'modular']),
  allow_duplicate_keys: z.boolean().default(false),
  translation_context: translationContextSchema,
})

export type ProjectSettingsForm = z.infer<typeof projectSettingsSchema>

export const moduleCreateSchema = z.object({
  slug: z
    .string()
    .min(1, 'Slug is required')
    .max(128)
    .regex(/^[a-z][a-z0-9_-]*$/, 'Slug must start with a letter and contain only lowercase letters, numbers, underscores, or hyphens'),
  name: z.string().min(1, 'Name is required').max(255),
  description: z.string().optional(),
  translation_context: translationContextSchema,
})

export type ModuleCreateForm = z.infer<typeof moduleCreateSchema>

export const tagCreateSchema = z.object({
  name: z.string().min(1, 'Name is required').max(128),
  color: z.string().default('#65707b'),
})

export type TagCreateForm = z.infer<typeof tagCreateSchema>

export const stringCreateSchema = z.object({
  key: z.string().min(1, 'Key is required').max(512),
  source_text: z.string().min(1, 'Source text is required'),
  description: z.string().optional(),
  module_id: z.string().optional(),
  tag_ids: z.array(z.string()).default([]),
  status: z.enum(['draft', 'public']).default('draft'),
  translations: z.record(z.string()).default({}),
})

export type StringCreateForm = z.infer<typeof stringCreateSchema>

export const apiKeyCreateSchema = z.object({
  name: z.string().min(1, 'Name is required').max(255),
})

export type ApiKeyCreateForm = z.infer<typeof apiKeyCreateSchema>
