// ── Enums ─────────────────────────────────────────────────────────────
export type TranslationStatus = 'draft' | 'public'
export type ProjectLayout = 'flat' | 'modular'
export type ProjectRole = 'admin' | 'editor'
export type JobStatus = 'pending' | 'running' | 'completed' | 'failed'

// ── Auth ───────────────────────────────────────────────────────────────
export interface User {
  id: string
  email: string
  name: string
  avatar_url: string | null
}

// ── Languages ──────────────────────────────────────────────────────────
export interface Language {
  code: string
  name: string
}

export interface LocaleCoverage {
  locale: string
  translated: number
  missing: number
}

export interface ProjectCoverage {
  total: number
  locales: LocaleCoverage[]
}

// ── Projects ───────────────────────────────────────────────────────────
export interface ProjectSummary {
  id: string
  name: string
  slug: string
  base_language: string
  target_languages: string[]
  layout: ProjectLayout
  allow_duplicate_keys: boolean
  string_count: number
  created_at: string | null
  updated_at: string | null
  /** Session membership. Absent or null for API-key bootstrap. */
  role?: ProjectRole | null
}

export interface ProjectMember {
  user_id: string
  email: string
  name: string
  role: ProjectRole
  created_at: string | null
}

export interface Project extends ProjectSummary {
  can_change_base_language: boolean
  translation_context: string | null
}

export interface ProjectCreate {
  allow_duplicate_keys?: boolean
  name: string
  translation_context?: string | null
  slug?: string
  base_language?: string
  target_languages: string[]
  layout: ProjectLayout
}

export interface ProjectUpdate {
  allow_duplicate_keys?: boolean
  name?: string
  base_language?: string
  target_languages?: string[]
  layout?: ProjectLayout
  translation_context?: string | null
}

// ── API Keys ───────────────────────────────────────────────────────────
export interface ApiKey {
  id: string
  name: string
  key_prefix: string
  created_by: string | null
  created_at: string | null
  last_used_at: string | null
  revoked_at: string | null
}

export interface ApiKeyCreated extends ApiKey {
  key: string
}

// ── Modules ────────────────────────────────────────────────────────────
export interface Module {
  id: string
  slug: string
  name: string
  description: string | null
  translation_context: string | null
  position: number
  string_count: number
}

export interface ModuleCreate {
  slug: string
  name: string
  description?: string
  translation_context?: string | null
  position?: number
}

export interface ModuleUpdate {
  slug?: string
  name?: string
  description?: string
  translation_context?: string | null
  position?: number
}

// ── Tags ───────────────────────────────────────────────────────────────
export interface Tag {
  id: string
  name: string
  color: string
  string_count: number
}

export interface TagCreate {
  name: string
  color?: string
}

export interface TagUpdate {
  name?: string
  color?: string
}

// ── Strings ────────────────────────────────────────────────────────────
export interface Translation {
  id: string | null
  locale: string
  value: string
  published_value: string | null
  confidence: number | null
  updated_at: string | null
}

export interface StringEntry {
  id: string
  key: string
  source_text: string
  description: string | null
  status: TranslationStatus
  pending_delete: boolean
  deleted_at: string | null
  has_unpublished_changes: boolean
  published_at: string | null
  published_key: string | null
  published_source_text: string | null
  published_module_id: string | null
  published_module_slug: string | null
  module_id: string | null
  module_slug: string | null
  tags: Tag[]
  created_at: string | null
  created_by_type: string | null
  created_by_label: string | null
  updated_at: string | null
  updated_by_type: string | null
  updated_by_label: string | null
  translations: Translation[]
}

export interface StringCreate {
  key: string
  source_text: string
  description?: string | null
  module_id?: string | null
  tag_ids?: string[]
  status?: TranslationStatus
  translations?: Record<string, string>
  translation_scores?: Record<string, number>
}

export interface StringUpdate {
  key?: string
  source_text?: string
  description?: string | null
  module_id?: string | null
  tag_ids?: string[]
  status?: TranslationStatus
  translations?: Record<string, string>
  translation_scores?: Record<string, number | null>
  expected?: Omit<StringUpdate, 'expected' | 'translation_scores'> & {
    translation_scores?: Record<string, number | null>
  }
}

export type EditorProposal =
  | { mode: 'create'; values: Omit<StringCreate, 'status'> }
  | { mode: 'update'; string_id: string; values: Omit<StringUpdate, 'status' | 'expected'> & {
      expected: Omit<NonNullable<StringUpdate['expected']>, 'status'>
    } }

export interface EditorPreview {
  entry: StringEntry
  fingerprint: string
}

/** One pasted key for Add many. Omit source_text for a target-language paste. */
export interface PasteRow {
  key: string
  source_text?: string
  translations?: Record<string, string>
  translation_scores?: Record<string, number | null>
}

export interface PasteReviewRequest {
  module_id?: string | null
  tag_ids?: string[]
  rows: PasteRow[]
}

export interface PasteReview {
  /** `issues`: QA of each non-empty projected translation, by locale. */
  items: Array<{
    key: string
    mode: 'create' | 'update'
    entry: StringEntry
    issues?: Record<string, QaIssue[]>
  }>
  /** Catalog baseline the rows were projected from; saves are rejected when it changes. */
  fingerprint: string
}

export interface PasteSaveRequest extends PasteReviewRequest {
  action: 'draft' | 'publish'
  fingerprint: string
}

export interface PasteSaveResult {
  action: 'draft' | 'publish'
  created: number
  updated: number
  changed?: number
  published: number
  batch_id: string
}

export interface EditorSaveRequest {
  proposal: EditorProposal
  action: 'save_draft' | 'publish'
  fingerprint?: string
}

export interface TranslationUpdate {
  value: string
  expected?: string
}

export interface StringListResponse {
  items: StringEntry[]
  total: number
  page: number
  page_size: number
}

// ── Batch ──────────────────────────────────────────────────────────────
export type BatchAction =
  | 'publish'
  | 'unpublish'
  | 'delete'
  | 'discard_changes'
  | 'discard_delete'
  | 'restore'
  | 'restore_last_history'
  | 'move_module'
  | 'add_tags'
  | 'remove_tags'

export interface BatchFilter {
  module_id?: string
  unassigned_module?: boolean
  tag_id?: string
  untagged?: boolean
  q?: string
  missing_locale?: string
  missing_any?: boolean
  complete_locale?: string
  status?: TranslationStatus
  pending_delete?: boolean
  never_published?: boolean
  has_unpublished_changes?: boolean
  deleted?: boolean
  max_confidence?: number
  batch_id?: string
  updated_within_days?: 7 | 30
  since?: string
  until?: string
}

export interface BatchRequest {
  action: BatchAction
  string_ids?: string[]
  filter?: BatchFilter
  payload?: Record<string, unknown>
  fingerprint?: string
}

export type StringSelectionRequest = Pick<BatchRequest, 'string_ids' | 'filter'>

export interface StringSelectionEntry {
  id: string
  status: TranslationStatus
  deleted: boolean
  pending_delete: boolean
  released: boolean
  has_unpublished_changes: boolean
}

export interface BatchResult {
  affected: number
  batch_id: string
}

export type PublishPreviewKind = 'new' | 'update' | 'removal' | 'noop'

export interface PublishPreviewCounts {
  new: number
  update: number
  removal: number
  noop: number
}

export interface PublishPreviewRequest {
  string_ids?: string[]
  filter?: BatchFilter
  page?: number
  page_size?: number
  kind?: PublishPreviewKind
  order?: 'key' | 'kind'
}

export interface PublishPreviewEntries {
  items: StringEntry[]
  fingerprint: string
  total?: number
  page?: number
  page_size?: number
  counts?: PublishPreviewCounts
}

// ── Translate ──────────────────────────────────────────────────────────
export interface TranslateRequest extends BatchFilter {
  scope?: 'missing' | 'strings' | 'module' | 'tag'
  string_ids?: string[]
  locales?: string[]
  overwrite?: boolean
  page?: number
  page_size?: number
  descriptions?: Record<string, string>
  exclude_cells?: Record<string, string[]>
}

export interface TranslateProposalRequest extends TranslateRequest {
  expected_batch_fingerprint?: string
}

export interface TranslateResult {
  translated_count: number
  skipped_source_conflicts: TranslationSourceConflict[]
  locales: string[]
  job_id: string | null
}

export interface TranslatePreviewRequest {
  source_text: string
  description?: string
  module_id?: string | null
  locales?: string[]
}

export interface QaIssue {
  code: string
  severity: 'error' | 'warning'
  message: string
  start: number | null
  end: number | null
  detail: Record<string, unknown> | null
}

export interface TranslatePreviewBatchRequest {
  module_id?: string | null
  items: Array<{ id: string; source_text: string; locales: string[] }>
}

export interface TranslatePreviewBatchResult {
  items: Array<TranslatePreviewResult & { id: string }>
}

export interface TranslatePreviewResult {
  translations: Record<string, string>
  scores: Record<string, number>
  /** Key present (even `[]`) means that locale was checked. Missing key means it was not. */
  issues?: Record<string, QaIssue[]>
}

export interface TranslationQaRequest {
  source_text: string
  translation: string
  locale: string
}

export interface TranslationQaResult {
  locale: string
  issues: QaIssue[]
}

export interface TranslationMemoryMatch {
  string_id: string
  key: string
  module_id: string | null
  module_slug: string | null
  matched_source_text: string
  translation: string
  exact: boolean
  similarity: number
  issues: QaIssue[]
}

export interface TranslationMemoryRequest {
  source_text: string
  locales?: string[]
  string_id?: string
  expected_source_text?: string
}

export interface TranslationMemoryResult {
  source_text: string
  matches: Record<string, TranslationMemoryMatch[]>
}

export interface TranslateProposalItem {
  string_id: string
  key: string
  source_text: string
  status: TranslationStatus
  module_id?: string | null
  module_slug?: string | null
  module_name?: string | null
  description?: string | null
  translations: Record<string, string>
  scores?: Record<string, number>
  /** Key present (even `[]`) means that locale was checked. Missing key means it was not. */
  issues?: Record<string, QaIssue[]>
  memory?: Record<string, TranslationMemoryMatch[]>
  memory_error?: string | null
  existing_translations?: Record<string, string>
  existing_publishable?: boolean | null
  published_translation_differences?: Record<string, string> | null
  publishable_without_translation_changes?: boolean | null
  /** Local review state, sent as exclude_cells when requesting AI. */
  memory_selected?: string[]
  /** Local review state: locale → id of the match the user chose. */
  memory_choice?: Record<string, string>
}

export interface TranslateProposalsResult {
  locales: string[]
  items: TranslateProposalItem[]
  job_id: string | null
  total: number
  page: number
  page_size: number
}

export interface CliPushBatch extends PublishPreviewEntries {
  batch_id: string
  actor_label: string
  created_at: string | null
  created_count: number
  updated_count: number
  excluded_count: number
  missing_count?: number
  review_locales?: string[]
}

export interface CliPushPublishRequest {
  fingerprint: string
  items: Array<{
    string_id: string
    expected_source_text: string
    translations: Record<string, string>
    scores?: Record<string, number | null>
  }>
}

export interface TranslateApplyRequest {
  items: Array<{
    string_id: string
    expected_source_text: string
    translations: Record<string, string>
    scores?: Record<string, number>
    description?: string | null
    expected_description?: string | null
  }>
}

export interface TranslationSourceConflict {
  string_id: string
  key: string
  expected_source_text: string
  source_text: string
}

export interface TranslateApplyResult {
  translated_count: number
  batch_id: string
  locales: string[]
}

/** Reviewed rows. Description edits are not part of review; the server rejects them. */
export interface TranslateReviewRequest {
  items: Array<{
    string_id: string
    expected_source_text: string
    translations: Record<string, string>
    scores?: Record<string, number>
  }>
}

export interface TranslateReview {
  /** Full proposed strings: the working copy after save, with published snapshots. */
  items: StringEntry[]
  fingerprint: string
}

export interface TranslateSaveRequest extends TranslateReviewRequest {
  action: 'draft' | 'publish'
  fingerprint?: string
}

export interface TranslateSaveResult {
  action: 'draft' | 'publish'
  translated_count: number
  string_count: number
  published_count: number
  batch_id: string
}

// ── Jobs ───────────────────────────────────────────────────────────────
export interface TranslateJobProgress {
  phase: string
  chunks_done: number
  chunks_total: number
}

export interface Job {
  id: string
  kind: string
  status: JobStatus
  result: Record<string, unknown> | null
  error: string | null
  created_at: string | null
  completed_at: string | null
  progress: TranslateJobProgress | null
}

export interface BatchRevertResult {
  reverted: number
  batch_id: string
}

/** 202 body when a large import or undo runs as a background job. */
export interface JobAccepted {
  job_id: string
  status: JobStatus
  kind: string
}

// ── Activities ─────────────────────────────────────────────────────────
export type ActivityChangeScope = 'draft' | 'published'
export type ActivityChangeKind = 'field' | 'translation' | 'tags'

export interface ActivityChange {
  field: string
  before: string | null
  after: string | null
  locale: string | null
  scope: ActivityChangeScope
  kind: ActivityChangeKind
}

export interface ActivityCore {
  id: string
  actor_type: string
  actor_id: string | null
  actor_label: string
  action: string
  entity_type: string
  entity_id: string
  string_id: string | null
  locale: string | null
  event_type: string
  summary: string
  batch_id: string | null
  batch_kind: string | null
  revert_of_id: string | null
  reverted_by_id: string | null
  is_revertible: boolean
  created_at: string | null
  changed: ActivityChange[]
}

/** Full activity row including snapshots (write responses: restore, revert). */
export interface Activity extends ActivityCore {
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
}

export interface ActivityListItem extends ActivityCore {
  string_key: string | null
  changed_count: number
  is_history_restorable: boolean
  restore_blocked_reason: string | null
}

export interface RestoreVersionResult extends Activity {
  notice: string
  pending_delete: boolean
}

export interface ActivityListResponse {
  items: ActivityListItem[]
  total: number
  page: number
  page_size: number
}

export interface ActivityFeedChild {
  id: string
  event_type: string
  summary: string
  string_id: string | null
  string_key: string | null
  locale: string | null
  changed: ActivityChange[]
  changed_count: number
}

export interface ActivityFeedCard {
  id: string
  kind: 'single' | 'batch'
  event_type: string
  summary: string
  actor_type: string
  actor_label: string
  created_at: string | null
  string_id: string | null
  string_key: string | null
  locale: string | null
  batch_id: string | null
  batch_kind: string | null
  children_count: number
  is_undoable: boolean
  counts: Record<string, number>
  changed: ActivityChange[]
  changed_count: number
  children: ActivityFeedChild[]
}

export interface ActivityFeedResponse {
  items: ActivityFeedCard[]
  total: number
  page: number
  page_size: number
}

export interface ActivityLink {
  id: string
  summary: string
  created_at: string | null
}

export interface ActivityDetail extends ActivityCore {
  string_key: string | null
  module_name: string | null
  is_history_restorable: boolean
  restore_blocked_reason: string | null
  revert_of: ActivityLink | null
  reverted_by: ActivityLink | null
}

export type RevertPreviewOutcome =
  | 'restore_values'
  | 'move_to_deleted'
  | 'recreate'
  | 'already_reverted'
  | 'missing'

export interface RevertPreviewConflict {
  activity_id: string
  string_key: string | null
}

export interface RevertPreviewItem {
  activity_id: string
  string_id: string | null
  string_key: string | null
  outcome: RevertPreviewOutcome
  conflict: boolean
  blocked_reason: string | null
  affects_published: boolean
  change_count: number
  changes: ActivityChange[]
}

export interface RevertPreviewOutcomeCounts {
  restore_values: number
  move_to_deleted: number
  recreate: number
  already_reverted: number
  missing: number
}

export interface RevertPreview {
  can_revert: boolean
  blocked_reason: string | null
  items: RevertPreviewItem[]
  conflicts: RevertPreviewConflict[]
  total: number
  conflict_count: number
  requires_force: boolean
  affects_published: boolean
  outcome_counts: RevertPreviewOutcomeCounts
}

export interface RestorePreview {
  string_id: string
  activity_id: string
  can_restore: boolean
  blocked_reason: string | null
  already_matches: boolean
  pending_delete: boolean
  notice: string | null
  changes: ActivityChange[]
}

// ── Import / Export ────────────────────────────────────────────────────
export interface ImportDiffItem {
  key: string
  source_text: string
}

export interface ImportDiff {
  create: ImportDiffItem[]
  update: ImportDiffItem[]
  orphan: ImportDiffItem[]
  create_count: number
  update_count: number
  orphan_count: number
}

export interface ImportResult {
  created: number
  updated: number
  total: number
  dry_run: boolean
  diff: ImportDiff | null
  batch_id: string | null
}
