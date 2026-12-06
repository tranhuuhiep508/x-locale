import { api } from '@/lib/api/client'
import { resolveStringTimeForApi } from '@/lib/time-range'
import type {
  EditorProposal,
  EditorPreview,
  EditorSaveRequest,
  PasteReview,
  PasteReviewRequest,
  PasteSaveRequest,
  PasteSaveResult,
  TranslatePreviewBatchRequest,
  TranslatePreviewBatchResult,
  CliPushBatch,
  CliPushPublishRequest,
  BatchRequest,
  BatchResult,
  PublishPreviewEntries,
  PublishPreviewRequest,
  StringCreate,
  StringEntry,
  StringListResponse,
  StringSelectionEntry,
  StringSelectionRequest,
  StringUpdate,
  TranslateApplyRequest,
  TranslateApplyResult,
  TranslateReview,
  TranslateReviewRequest,
  TranslateSaveRequest,
  TranslateSaveResult,
  TranslatePreviewRequest,
  TranslatePreviewResult,
  TranslateProposalRequest,
  TranslateProposalsResult,
  TranslateRequest,
  TranslateResult,
  TranslationQaRequest,
  TranslationQaResult,
  TranslationMemoryRequest,
  TranslationMemoryResult,
} from '@/lib/api/types'

export type StringListParams = {
  module?: string
  unassigned_module?: boolean
  tag?: string
  untagged?: boolean
  q?: string
  missing_locale?: string
  missing_any?: boolean
  complete_locale?: string
  status?: string
  pending_delete?: boolean
  never_published?: boolean
  has_unpublished_changes?: boolean
  deleted?: boolean
  max_confidence?: number
  batch_id?: string
  updated_within_days?: 7 | 30
  period?: string
  since?: string
  until?: string
  page?: number
  page_size?: number
  sort?: string
  order?: 'asc' | 'desc'
}

/** Catalog query params. `batch_kind` is a chip label only and is not sent. */
export function toStringListParams(
  search: StringListParams & { batch_kind?: string },
): StringListParams {
  const time = resolveStringTimeForApi(search)
  return {
    module: search.module,
    unassigned_module: search.unassigned_module,
    tag: search.tag,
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
    page: search.page,
    page_size: search.page_size,
    sort: search.sort,
    order: search.order,
  }
}

export const stringsApi = {
  editorPreview: (projectId: string, proposal: EditorProposal) =>
    api.post<EditorPreview>(`/projects/${projectId}/strings/editor-preview`, { proposal }),
  editorSave: (projectId: string, body: EditorSaveRequest) =>
    api.post<StringEntry>(`/projects/${projectId}/strings/editor-save`, body),
  pasteReview: (projectId: string, body: PasteReviewRequest) =>
    api.post<PasteReview>(`/projects/${projectId}/strings/paste-review`, body),
  pasteSave: (projectId: string, body: PasteSaveRequest) =>
    api.post<PasteSaveResult>(`/projects/${projectId}/strings/paste-save`, body),
  saveCliPushBatch: (projectId: string, batchId: string, body: CliPushPublishRequest) =>
    api.post<BatchResult>(`/projects/${projectId}/cli-push-batches/${batchId}/draft`, body),
  publishCliPushBatch: (projectId: string, batchId: string, body: CliPushPublishRequest) =>
    api.post<BatchResult>(`/projects/${projectId}/cli-push-batches/${batchId}/publish`, body),
  cliPushBatch: (projectId: string, batchId: string, params?: { page?: number; page_size?: number }) =>
    api.get<CliPushBatch>(`/projects/${projectId}/cli-push-batches/${batchId}`, params),
  translateMemory: (projectId: string, body: TranslationMemoryRequest) =>
    api.post<TranslationMemoryResult>(`/projects/${projectId}/translate/memory`, body),
  list: (projectId: string, params: StringListParams) =>
    api.get<StringListResponse>(`/projects/${projectId}/strings`, params),
  selection: (projectId: string, body: StringSelectionRequest, signal?: AbortSignal) =>
    api.post<StringSelectionEntry[]>(`/projects/${projectId}/strings/selection`, body, undefined, undefined, signal),
  get: (projectId: string, id: string) =>
    api.get<StringEntry>(`/projects/${projectId}/strings/${id}`),
  create: (projectId: string, body: StringCreate) =>
    api.post<StringEntry>(`/projects/${projectId}/strings`, body),
  update: (projectId: string, id: string, body: StringUpdate) =>
    api.patch<StringEntry>(`/projects/${projectId}/strings/${id}`, body),
  delete: (projectId: string, id: string) =>
    api.delete(`/projects/${projectId}/strings/${id}`),
  batch: (projectId: string, body: BatchRequest) =>
    api.post<BatchResult>(`/projects/${projectId}/strings/batch`, body),
  publishPreview: (projectId: string, body: PublishPreviewRequest, signal?: AbortSignal) =>
    api.post<PublishPreviewEntries>(
      `/projects/${projectId}/strings/publish-preview`,
      body,
      undefined,
      undefined,
      signal,
    ),
  translate: (projectId: string, body: TranslateRequest) =>
    api.post<TranslateResult>(`/projects/${projectId}/translate`, body),
  translatePreview: (projectId: string, body: TranslatePreviewRequest) =>
    api.post<TranslatePreviewResult>(`/projects/${projectId}/translate/preview`, body),
  translatePreviewBatch: (projectId: string, body: TranslatePreviewBatchRequest) =>
    api.post<TranslatePreviewBatchResult>(`/projects/${projectId}/translate/preview-batch`, body),
  translateProposals: (projectId: string, body: TranslateProposalRequest) =>
    api.post<TranslateProposalsResult>(`/projects/${projectId}/translate/proposals`, body),
  translateMissing: (projectId: string, body: TranslateRequest) =>
    api.post<TranslateProposalsResult>(`/projects/${projectId}/translate/missing`, body),
  translateApply: (projectId: string, body: TranslateApplyRequest) =>
    api.post<TranslateApplyResult>(`/projects/${projectId}/translate/apply`, body),
  translateReview: (projectId: string, body: TranslateReviewRequest) =>
    api.post<TranslateReview>(`/projects/${projectId}/translate/review`, body),
  translateSave: (projectId: string, body: TranslateSaveRequest) =>
    api.post<TranslateSaveResult>(`/projects/${projectId}/translate/save`, body),
  translateQa: (projectId: string, body: TranslationQaRequest) =>
    api.post<TranslationQaResult>(`/projects/${projectId}/translate/qa`, body),
}
