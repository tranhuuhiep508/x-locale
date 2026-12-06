import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useTransition,
  lazy,
  Suspense,
} from 'react'
import { getRouteApi, useLocation, useNavigate, useRouter } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  getCoreRowModel,
  useReactTable,
  type ColumnPinningState,
  type PaginationState,
  type RowSelectionState,
  type VisibilityState,
} from '@tanstack/react-table'
import { AlignLeft, ChevronDown, ListPlus, Plus, Rows3, Rows4, SearchX, Wand2 } from 'lucide-react'
import { DataTable } from '@/components/data-table/data-table'
import { PageHeader } from '@/components/layout/PageHeader'
import { DataTablePagination } from '@/components/data-table/data-table-pagination'
import { DataTableViewOptions } from '@/components/data-table/data-table-view-options'
import { catalogEmptyCopy } from '@/features/strings/batch-filter'
import { useClearStringSelection } from '@/features/strings/selection-reset'
import { BatchActionBar } from '@/features/strings/BatchActionBar'
import { useBatchSelection } from '@/features/strings/use-batch-selection'
import { batchSkippedMessage, type SelectionBatchRequest } from '@/features/strings/batch-selection'
import { BatchMoveDialog, BatchTagDialog } from '@/features/strings/BatchDialogs'
import { AddManyStringsDialog } from '@/features/strings/AddManyStringsDialog'
import { StringsFilters, hasActiveStringFilters } from '@/features/strings/StringsFilters'
import {
  catalogSortChanged,
  catalogSortSearchUpdates,
  sortingStateFromSearch,
} from '@/features/strings/catalog-sort'
import type { CatalogSortField } from '@/features/strings/catalog-sort'
import { getStringColumns } from '@/features/strings/string-columns'
import { releaseRowClassName, releaseState } from '@/features/strings/working-copy'
import {
  TranslateReviewDialog,
  jobStillRunning,
  proposalsFromJobResult,
} from '@/features/strings/TranslateReviewDialog'
import { PublishPreviewDialog } from '@/features/strings/PublishPreviewDialog'
import {
  PUBLISH_PREVIEW_PAGE_SIZE,
  buildPublishPreview,
  countPublishableChanges,
  isPublishFingerprintMismatch,
  publicationErrorMessage,
  publishConfirmRequest,
  reviewPublishSource,
  searchToBatchFilter,
  type PublishKind,
  type PublishPreviewCounts,
  type PublishPreviewScope,
} from '@/features/strings/publish-preview'
import {
  batchSuccessMessage,
  unpublishConfirmCopy,
} from '@/features/strings/batch-feedback'
import {
  TRANSLATE_MISSING_PAGE_SIZE,
  sourceConflicts,
  createMissingReviewRequest,
  excludedMemoryCells,
  mergeProposalResults,
  reviewedPayloadFromDrafts,
  saveSuccessMessage,
  valueConflictMessage,
  valueConflicts,
  type MissingReviewRequest,
} from '@/features/strings/translate-review'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { jobsApi } from '@/lib/api/jobs'
import { ApiError } from '@/lib/api/client'
import { stringsApi } from '@/lib/api/strings'
import type {
  BatchAction,
  PublishPreviewRequest,
  StringEntry,
  StringListResponse,
  TranslateProposalItem,
  TranslateRequest,
  TranslateReview,
  TranslateSaveRequest,
} from '@/lib/api/types'
import {
  modulesQuery,
  projectQuery,
  stringsQuery as stringsQueryOptions,
  tagsQuery,
} from '@/lib/queries'
import { queryKeys } from '@/lib/query-keys'
import { resolveStringsSearch } from '@/lib/schemas'
import type { StringsSearch } from '@/lib/schemas'
import { useToast } from '@/lib/toast'

const StringFormDialog = lazy(() => import('@/features/strings/StringFormDialog'))

const stringsRoute = getRouteApi('/projects/$projectRef/strings')

type ReviewPayload = TranslateSaveRequest['items']
type SaveVariables = {
  action: TranslateSaveRequest['action']
  payload: ReviewPayload
  fingerprint?: string
  items?: TranslateProposalItem[]
}

const STRING_COLUMN_PINNING: ColumnPinningState = {
  left: ['select', 'key'],
  right: ['actions'],
}

const DENSITY_STORAGE_KEY = 'x-locale:strings-density'
type TableDensity = 'comfortable' | 'compact'

function readStoredDensity(): TableDensity {
  try {
    return window.localStorage.getItem(DENSITY_STORAGE_KEY) === 'compact'
      ? 'compact'
      : 'comfortable'
  } catch {
    return 'comfortable'
  }
}

function StringsTableSkeleton({ localeCount }: { localeCount: number }) {
  const cols = Math.max(1, Math.min(localeCount, 3))
  return (
    <div
      role="status"
      aria-label="Loading strings"
      className="flex h-full flex-col overflow-hidden bg-card"
    >
      <div className="flex items-center gap-4 border-b border-border/80 bg-muted px-4 py-2.5">
        <Skeleton className="size-4 rounded" />
        <Skeleton className="h-3.5 w-28" />
        <Skeleton className="h-3.5 w-40" />
        {Array.from({ length: cols }).map((_, idx) => (
          <Skeleton key={idx} className="hidden h-3.5 w-24 sm:block" />
        ))}
        <Skeleton className="ml-auto h-3.5 w-16" />
      </div>
      <div className="divide-y divide-border/65">
        {Array.from({ length: 8 }).map((_, rowIdx) => (
          <div key={rowIdx} className="flex items-center gap-4 px-4 py-3.5">
            <Skeleton className="size-4 shrink-0 rounded" />
            <div className="flex w-44 shrink-0 flex-col gap-1.5">
              <Skeleton className="h-3.5 w-36" />
              <Skeleton className="h-3 w-16" />
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <Skeleton className="h-3.5 w-3/4" />
              <Skeleton className="h-3 w-1/2" />
            </div>
            {Array.from({ length: cols }).map((_, colIdx) => (
              <Skeleton key={colIdx} className="hidden h-3.5 w-28 sm:block" />
            ))}
            <Skeleton className="ml-auto h-5 w-12 rounded-full" />
          </div>
        ))}
      </div>
    </div>
  )
}

function AddStringMenu({
  size = 'sm',
  align = 'end',
  className,
  onAddSingle,
  onAddMany,
}: {
  size?: 'sm' | 'default'
  align?: 'center' | 'end'
  className?: string
  onAddSingle: (opener: HTMLButtonElement | null) => void
  onAddMany: (opener: HTMLButtonElement | null) => void
}) {
  const triggerRef = useRef<HTMLButtonElement>(null)

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button ref={triggerRef} size={size} className={className}>
          <Plus data-icon="inline-start" className={size === 'sm' ? 'size-3.5' : undefined} />
          Add string
          <ChevronDown data-icon="inline-end" className="size-3.5 text-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} aria-label="Add string options" className="w-56">
        <DropdownMenuGroup>
          <DropdownMenuItem
            aria-label="Add single string"
            onSelect={() => onAddSingle(triggerRef.current)}
            className="items-start gap-2.5 px-2.5 py-2 text-left"
          >
            <Plus className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="flex min-w-0 flex-col">
              <span className="text-sm font-medium leading-tight">Add single string</span>
              <span className="text-xs text-muted-foreground">Key, context &amp; translations</span>
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem
            aria-label="Add many"
            onSelect={() => onAddMany(triggerRef.current)}
            className="items-start gap-2.5 px-2.5 py-2 text-left"
          >
            <ListPlus className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="flex min-w-0 flex-col">
              <span className="text-sm font-medium leading-tight">Add many</span>
              <span className="text-xs text-muted-foreground">Paste JSON or CSV lines</span>
            </span>
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function StringsPage() {
  const { projectRef: projectId } = stringsRoute.useParams()
  const rawSearch = stringsRoute.useSearch()
  const search = resolveStringsSearch(rawSearch)
  const navigate = useNavigate({ from: '/projects/$projectRef/strings' })
  const router = useRouter()
  const savedStringFocus = useLocation({ select: ({ state }) => state.savedStringFocus })
  const [, startTransition] = useTransition()
  const qc = useQueryClient()
  const toast = useToast()

  const [rowSelection, setRowSelection] = useState<RowSelectionState>({})
  const [selectionSnapshot, setSelectionSnapshot] = useState<string[] | null>(null)
  const [selectingAll, setSelectingAll] = useState(false)
  const selectAllRequest = useRef<AbortController | null>(null)
  const clearSelection = useCallback(() => {
    selectAllRequest.current?.abort()
    selectAllRequest.current = null
    setSelectingAll(false)
    setSelectionSnapshot(null)
    setRowSelection({})
  }, [])
  useClearStringSelection(search, clearSelection)
  useEffect(() => {
    clearSelection()
    return () => selectAllRequest.current?.abort()
  }, [projectId, clearSelection])
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({
    created_at: false,
    created_by_label: false,
  })
  const [dialogOpen, setDialogOpen] = useState(false)
  const [addManyOpen, setAddManyOpen] = useState(false)
  const [dialogEntry, setDialogEntry] = useState<StringEntry | null>(null)
  const [dialogTab, setDialogTab] = useState<'details' | 'history'>('details')
  const dialogOpener = useRef<HTMLElement | null>(null)
  const savedRow = useRef<HTMLTableRowElement>(null)
  const focusedSavedString = useRef<number | undefined>(undefined)
  const [restoreLastConfirm, setRestoreLastConfirm] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [savedReviewBatch, setSavedReviewBatch] = useState<{ id: string; message: string } | null>(null)
  const reviewRequestRef = useRef<MissingReviewRequest | null>(null)
  const [reviewPage, setReviewPage] = useState(1)
  const [reviewPageSize, setReviewPageSize] = useState(TRANSLATE_MISSING_PAGE_SIZE)
  const [reviewTotal, setReviewTotal] = useState(0)
  const [proposalJobId, setProposalJobId] = useState<string | null>(null)
  const [loadedReviewItems, setLoadedReviewItems] = useState<TranslateProposalItem[]>([])
  const [proposalItems, setProposalItems] = useState<TranslateProposalItem[]>([])
  const [applySourceConflicts, setApplySourceConflicts] = useState<ReturnType<typeof sourceConflicts>>([])
  const regenerationIds = useRef<string[] | null>(null)
  const [recoveryMessage, setRecoveryMessage] = useState<string | null>(null)
  const [proposalsReady, setProposalsReady] = useState(false)
  // Frozen publication review: exactly these rows publish, against this fingerprint.
  const [publishReview, setPublishReview] = useState<{
    payload: ReviewPayload
    review: TranslateReview
  } | null>(null)
  const [showMoveModule, setShowMoveModule] = useState(false)
  const [showAddTags, setShowAddTags] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState(false)
  const [unpublishConfirm, setUnpublishConfirm] = useState(false)
  const [publishOpen, setPublishOpen] = useState(false)
  const [publishEntries, setPublishEntries] = useState<StringEntry[] | null>(null)
  const [publishFingerprint, setPublishFingerprint] = useState<string | null>(null)
  const [publishPage, setPublishPage] = useState(1)
  const [publishKind, setPublishKind] = useState<PublishKind | null>(null)
  const [publishTotal, setPublishTotal] = useState(0)
  const [publishCounts, setPublishCounts] = useState<PublishPreviewCounts | null>(null)
  const publishRequestRef = useRef<PublishPreviewScope | null>(null)
  const publishFingerprintRef = useRef<string | null>(null)
  const publishHasEntriesRef = useRef(false)
  const publishPreviewRequestId = useRef(0)
  const [searchInput, setSearchInput] = useState(search.q ?? '')
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [density, setDensity] = useState<TableDensity>(readStoredDensity)

  function updateDensity(next: TableDensity) {
    setDensity(next)
    try {
      window.localStorage.setItem(DENSITY_STORAGE_KEY, next)
    } catch {
      // Ignore storage errors in restricted environments
    }
  }

  useEffect(() => {
    setSearchInput(search.q ?? '')
  }, [search.q, search.batch_id, search.saved_string, savedStringFocus])

  const applySearchQ = useEffectEvent((value: string) => {
    startTransition(() => {
      navigate({
        search: (prev) => ({
          ...prev,
          q: value || undefined,
          saved_string: undefined,
          page: 1,
        }),
      })
    })
  })

  useEffect(() => {
    const handle = window.setTimeout(() => {
      const next = searchInput.trim()
      const current = (search.q ?? '').trim()
      if (next !== current) {
        applySearchQ(next)
      }
    }, 300)
    return () => window.clearTimeout(handle)
  }, [searchInput, search.q, search.batch_id, search.saved_string, savedStringFocus])

  const stringsResult = useQuery(stringsQueryOptions(projectId, search, savedStringFocus))
  const catalogLoading = stringsResult.isLoading ||
    Boolean((search.saved_string || search.batch_id) && stringsResult.isPending)
  const pendingStringsResult = useQuery(
    stringsQueryOptions(projectId, { has_unpublished_changes: true, page: 1, page_size: 1 }),
  )
  const pendingCount = pendingStringsResult.data?.total ?? 0
  const hasOtherStatusFilter = Boolean(search.status || search.pending_delete || search.never_published)
  const hasOtherTranslationFilter = Boolean(search.missing_locale || search.complete_locale)
  useEffect(() => {
    const row = savedRow.current
    if (dialogOpen || !row || savedStringFocus === undefined || focusedSavedString.current === savedStringFocus) return
    focusedSavedString.current = savedStringFocus
    row.focus({ preventScroll: true })
    row.scrollIntoView?.({ block: 'nearest' })
  }, [dialogOpen, savedStringFocus, stringsResult.data])

  const catalogSortSearch = useMemo(
    () => ({ sort: rawSearch.sort, order: rawSearch.order }),
    [rawSearch.sort, rawSearch.order],
  )
  const sorting = useMemo(() => sortingStateFromSearch(catalogSortSearch), [catalogSortSearch])

  const handleCatalogSortToggle = useCallback(
    (columnId: CatalogSortField) => {
      const updates = catalogSortSearchUpdates(catalogSortSearch, columnId)
      const sortChanged = catalogSortChanged(catalogSortSearch, updates)
      startTransition(() => {
        navigate({
          search: (prev) => ({
            ...prev,
            ...updates,
            page: sortChanged ? 1 : prev.page,
          }),
        })
      })
    },
    [catalogSortSearch, navigate],
  )

  useEffect(() => {
    if (!stringsResult.isError) return
    const err = stringsResult.error
    if (!(err instanceof ApiError) || err.status !== 400) return
    if (!rawSearch.sort && !rawSearch.order) return
    toast.error(err.message)
    startTransition(() => {
      navigate({
        search: (prev) => ({
          ...prev,
          sort: undefined,
          order: undefined,
        }),
      })
    })
  }, [stringsResult.isError, stringsResult.error, rawSearch.sort, rawSearch.order, navigate, toast])
  const modulesResult = useQuery(modulesQuery(projectId))
  const modules = modulesResult.data ?? []
  const { data: tags = [] } = useQuery(tagsQuery(projectId))
  const { data: project } = useQuery(projectQuery(projectId))
  const locales = useMemo(
    () => project?.target_languages.filter((locale) => locale !== project.base_language) ?? [],
    [project?.target_languages, project?.base_language],
  )

  function missingRequest(page: number): TranslateRequest {
    const request = reviewRequestRef.current
    if (!request) throw new Error('Translation review session is not open')
    return { ...request, page }
  }

  const invalidateStrings = useCallback(() => {
    qc.invalidateQueries({ queryKey: queryKeys.projects.strings.all(projectId) })
    qc.invalidateQueries({ queryKey: queryKeys.projects.activities.all(projectId) })
  }, [qc, projectId])

  const resetPublishPreviewState = useCallback(
    ({ close = false, clearScope = false }: { close?: boolean; clearScope?: boolean } = {}) => {
      publishFingerprintRef.current = null
      publishHasEntriesRef.current = false
      setPublishEntries(null)
      setPublishFingerprint(null)
      setPublishPage(1)
      setPublishKind(null)
      setPublishTotal(0)
      setPublishCounts(null)
      if (close) setPublishOpen(false)
      if (clearScope) publishRequestRef.current = null
    },
    [],
  )

  const previewMut = useMutation({
    mutationFn: ({ body }: { body: PublishPreviewRequest; requestId: number }) =>
      stringsApi.publishPreview(projectId, body),
    onSuccess: (res, { body, requestId }) => {
      if (requestId !== publishPreviewRequestId.current) return
      const pinned = publishFingerprintRef.current
      if (pinned !== null && res.fingerprint !== pinned) {
        toast.info('Working copy changed. Review the updated preview.')
        const scope = publishRequestRef.current
        if (scope && ((body.page ?? 1) !== 1 || body.kind)) {
          resetPublishPreviewState()
          dispatchPublishPreview(scope)
          return
        }
      }
      if (
        body.kind &&
        res.items.length === 0 &&
        res.counts &&
        countPublishableChanges(res.counts) > 0 &&
        publishRequestRef.current
      ) {
        dispatchPublishPreview(publishRequestRef.current, 1, null)
        return
      }
      publishFingerprintRef.current = res.fingerprint
      publishHasEntriesRef.current = true
      setPublishEntries(res.items)
      setPublishFingerprint(res.fingerprint)
      setPublishTotal(res.total ?? res.items.length)
      setPublishCounts(res.counts ?? null)
      setPublishPage(res.page ?? body.page ?? 1)
      setPublishKind(body.kind ?? null)
    },
    onError: (_err, { requestId }) => {
      if (requestId !== publishPreviewRequestId.current) return
      toast.error('Failed to load publish preview')
      if (publishHasEntriesRef.current) return
      resetPublishPreviewState({ close: true, clearScope: true })
    },
  })

  const loadPublishPreview = previewMut.mutate
  const dispatchPublishPreview = useCallback(
    (scope: PublishPreviewScope, page = 1, kind: PublishKind | null = null) => {
      publishPreviewRequestId.current += 1
      loadPublishPreview({
        body: {
          ...scope,
          page,
          page_size: PUBLISH_PREVIEW_PAGE_SIZE,
          order: 'kind',
          ...(kind ? { kind } : {}),
        },
        requestId: publishPreviewRequestId.current,
      })
    },
    [loadPublishPreview],
  )

  const batchMut = useMutation({
    mutationFn: ({ request }: SelectionBatchRequest) => stringsApi.batch(projectId, request),
    onSuccess: (data, { request: req, selectedCount }) => {
      invalidateStrings()
      clearSelection()
      setShowMoveModule(false)
      setShowAddTags(false)
      setDeleteConfirm(false)
      setRestoreLastConfirm(false)
      setUnpublishConfirm(false)
      if (req.action === 'publish') {
        resetPublishPreviewState({ close: true, clearScope: true })
      }
      const message = batchSuccessMessage(req.action, data.affected, selectedCount)
      if (message) {
        toast.success(message, req.action === 'publish' && data.affected > 0 ? {
          duration: 8000,
          action: { label: 'View changes', onClick: () => showChangedBatch(data.batch_id) },
        } : undefined)
      }
    },
    onError: (e, { request: req }) => {
      if (req.action === 'publish' && isPublishFingerprintMismatch(e)) {
        const body = publishRequestRef.current
        if (body) {
          resetPublishPreviewState()
          dispatchPublishPreview(body)
        }
        toast.info('Working copy changed. Review the updated preview.')
        return
      }
      toast.error(e instanceof Error ? e.message : 'Batch action failed')
    },
  })

  const missingRequestId = useRef(0)
  function requestMissingPage(page: number) {
    missingRequestId.current += 1
    missingMut.mutate({ request: missingRequest(page), requestId: missingRequestId.current })
  }
  const missingMut = useMutation({
    mutationFn: ({ request }: { request: TranslateRequest; requestId: number }) =>
      stringsApi.translateMissing(projectId, request),
    onSuccess: (res, { requestId }) => {
      if (requestId !== missingRequestId.current) return
      setApplySourceConflicts([])
      regenerationIds.current = null
      setRecoveryMessage(null)
      setLoadedReviewItems(res.items)
      setProposalItems(res.items)
      setReviewTotal(res.total)
      setReviewPage(res.page)
      setReviewPageSize(res.page_size)
      setProposalsReady(false)
    },
  })

  function acceptProposals(items: TranslateProposalItem[]) {
    const recovering = regenerationIds.current
    if (recovering) {
      const replacements = items.filter((item) => recovering.includes(item.string_id))
      const replaced = new Set(replacements.map((item) => item.string_id))
      setProposalItems((prev) => mergeProposalResults(prev, replacements.map((item) => ({
        ...item,
        description: prev.find((row) => row.string_id === item.string_id)?.description,
      }))))
      setApplySourceConflicts((prev) => prev.filter((item) => !replaced.has(item.string_id)))
      setRecoveryMessage(recovering.some((id) => !replaced.has(id))
        ? 'No replacement was produced for some changed strings. Retry or remove them from this review.'
        : null)
    } else {
      setProposalItems((prev) => mergeProposalResults(prev, items))
    }
    regenerationIds.current = null
    setProposalsReady(true)
  }

  const proposeMut = useMutation({
    mutationFn: (req: TranslateRequest) => stringsApi.translateProposals(projectId, req),
    onSuccess: (res) => {
      if (res.job_id) {
        setProposalJobId(res.job_id)
        return
      }
      acceptProposals(res.items)
    },
    onError: (error) => toast.error(error.message),
  })

  const proposalJobQuery = useQuery({
    queryKey: queryKeys.jobs.detail(proposalJobId ?? ''),
    queryFn: () => jobsApi.get(proposalJobId!),
    enabled: Boolean(proposalJobId),
    refetchInterval: (query) =>
      jobStillRunning(query.state.data) ? 1000 : false,
  })

  const acceptJobResult = useEffectEvent((job: NonNullable<typeof proposalJobQuery.data>) => {
    if (job.status === 'completed') {
      acceptProposals(proposalsFromJobResult(job.result))
      setProposalJobId(null)
    }
  })

  useEffect(() => {
    const job = proposalJobQuery.data
    if (!proposalJobId || !job) return
    if (job.status === 'completed') acceptJobResult(job)
  }, [proposalJobId, proposalJobQuery.data])

  /** Show stale-content conflicts in the editable review. Returns false for other errors. */
  function showWriteConflicts(error: unknown): boolean {
    const changedSources = sourceConflicts(error)
    const filledElsewhere = valueConflicts(error)
    if (!changedSources.length && !filledElsewhere.length) return false
    setApplySourceConflicts(changedSources)
    setRecoveryMessage(filledElsewhere.length ? valueConflictMessage(filledElsewhere) : null)
    setPublishReview(null)
    toast.error(changedSources.length
      ? 'Source text changed. Nothing was saved. Regenerate the changed strings.'
      : 'Some translations were filled elsewhere. Nothing was saved.')
    return true
  }

  // Only the latest review request may open the publication review.
  const reviewRequestId = useRef(0)
  function requestPublicationReview(payload: ReviewPayload) {
    reviewRequestId.current += 1
    reviewMut.mutate({ payload, requestId: reviewRequestId.current })
  }
  const reviewMut = useMutation({
    mutationFn: ({ payload }: { payload: ReviewPayload; requestId: number }) =>
      stringsApi.translateReview(projectId, { items: payload }),
    onSuccess: (review, { payload, requestId }) => {
      if (requestId !== reviewRequestId.current) return
      setPublishReview({ payload, review })
    },
    onError: (error, { requestId }) => {
      if (requestId !== reviewRequestId.current) return
      if (showWriteConflicts(error)) return
      setPublishReview(null)
      toast.error(error instanceof Error ? error.message : 'Failed to prepare the publication review')
    },
  })

  const saveMut = useMutation({
    onMutate: ({ items }: SaveVariables) => {
      // Keep the reviewer's edits as the dialog's items so a failed save loses nothing.
      if (items) setProposalItems(items)
    },
    mutationFn: ({ action, payload, fingerprint }: SaveVariables) =>
      stringsApi.translateSave(projectId, { action, items: payload, fingerprint }),
    onSuccess: (res) => {
      invalidateStrings()
      clearReviewBatch()
      setApplySourceConflicts([])
      setRecoveryMessage(null)
      setLoadedReviewItems([])
      setProposalItems([])
      setReviewPage(1)
      setReviewTotal(0)
      // Saving changes the queue's membership, so offsets from the old page are stale.
      requestMissingPage(1)
      if (res.translated_count > 0 || res.published_count > 0) {
        setSavedReviewBatch({ id: res.batch_id, message: saveSuccessMessage(res) })
      }
    },
    onError: (error, { action, payload }) => {
      if (action === 'publish' && isPublishFingerprintMismatch(error)) {
        toast.info('Content changed since review. Nothing was published. Review the updated changes.')
        requestPublicationReview(payload)
        return
      }
      if (showWriteConflicts(error)) return
      toast.error(publicationErrorMessage(error, 'Failed to save translations'))
    },
  })

  function clearReviewBatch() {
    reviewRequestId.current += 1
    setProposalJobId(null)
    setProposalsReady(false)
    setPublishReview(null)
    proposeMut.reset()
    reviewMut.reset()
  }

  function resetReview() {
    clearReviewBatch()
    setReviewOpen(false)
    setSavedReviewBatch(null)
    setApplySourceConflicts([])
    setRecoveryMessage(null)
    setLoadedReviewItems([])
    setProposalItems([])
    regenerationIds.current = null
    reviewRequestRef.current = null
    missingRequestId.current += 1
    missingMut.reset()
    saveMut.reset()
  }

  function showChangedBatch(batchId: string, batchKind?: string) {
    startTransition(() => {
      navigate({
        to: '/projects/$projectRef/strings',
        params: { projectRef: projectId },
        search: (prev) => ({ page: 1, page_size: prev.page_size, batch_id: batchId, batch_kind: batchKind }),
      })
    })
  }

  function closeReview() {
    if (saveMut.isPending || reviewMut.isPending || proposeMut.isPending) return
    resetReview()
  }

  function loadMissingPage(page: number) {
    if (!reviewRequestRef.current || saveMut.isPending || reviewGenerating) return
    setProposalJobId(null)
    requestMissingPage(page)
  }

  const requestPublishPreview = useCallback(
    (body: PublishPreviewScope, opener: HTMLElement | null = null) => {
      dialogOpener.current = opener
      publishRequestRef.current = body
      resetPublishPreviewState()
      setPublishOpen(true)
      dispatchPublishPreview(body)
    },
    [dispatchPublishPreview, resetPublishPreviewState],
  )

  function handlePublishPageChange(nextPage: number) {
    const scope = publishRequestRef.current
    if (!scope || batchMut.isPending) return
    dispatchPublishPreview(scope, nextPage, publishKind)
  }

  function handlePublishKindChange(nextKind: PublishKind | null) {
    const scope = publishRequestRef.current
    if (!scope || batchMut.isPending) return
    dispatchPublishPreview(scope, 1, nextKind)
  }

  const openEditor = useCallback((entry: StringEntry | null, opener: HTMLElement | null, tab: 'details' | 'history' = 'details') => {
    dialogOpener.current = opener
    setDialogEntry(entry)
    setDialogTab(tab)
    setDialogOpen(true)
  }, [])

  function openAddMany(opener: HTMLButtonElement | null) {
    dialogOpener.current = opener
    setAddManyOpen(true)
  }

  function closeEditor() {
    setDialogOpen(false)
    setDialogEntry(null)
    setDialogTab('details')
  }

  function restoreDialogFocus(event: Event) {
    event.preventDefault()
    const opener = dialogOpener.current
    if (opener?.isConnected) {
      opener.focus({ preventScroll: true })
      if (document.activeElement === opener) return
    }
    searchInputRef.current?.focus({ preventScroll: true })
  }

  function savedString(entry: StringEntry, action: 'save_draft' | 'publish') {
    const stringsKey = queryKeys.projects.strings.all(projectId)
    // Replace existing rows immediately. The refetch resolves filter membership and ordering.
    qc.setQueriesData<StringListResponse>({
      queryKey: stringsKey,
      predicate: ({ queryKey }) => {
        const scope = queryKey[stringsKey.length]
        return typeof scope === 'object' || scope === 'saved'
      },
    }, (current) => {
      if (!current?.items.some((item) => item.id === entry.id)) return undefined
      return { ...current, items: current.items.map((item) => item.id === entry.id ? entry : item) }
    })
    toast.success(action === 'publish' ? 'String saved and published' : 'String saved as draft', {
      duration: 8000,
      action: {
        label: 'View changes',
        onClick: (event) => {
          // Let the toast restore its previous focus before the saved row takes focus.
          event.currentTarget.blur()
          showSavedString(entry)
        },
      },
    })
  }

  function showSavedString(entry: StringEntry) {
    const nextSearch = {
      q: entry.key,
      saved_string: entry.id,
      page: 1,
      page_size: search.page_size,
      sort: search.sort,
      order: search.order,
    }
    const destination = {
      to: '/projects/$projectRef/strings' as const,
      params: { projectRef: projectId },
      search: nextSearch,
    }
    void router.navigate({
      ...destination,
      replace: router.buildLocation(destination).href === router.state.location.href,
      state: (prev) => ({ savedStringFocus: Math.max(Date.now(), (prev.savedStringFocus ?? 0) + 1) }),
    })
  }

  function setFilter(updates: Partial<StringsSearch>) {
    startTransition(() => {
      navigate({ search: (prev) => ({ ...prev, ...updates, saved_string: undefined, page: 1 }) })
    })
  }

  const strings = stringsResult.data?.items
  const data = useMemo(() => strings ?? [], [strings])
  useEffect(() => {
    const opener = dialogOpener.current
    if (dialogOpen || addManyOpen || reviewOpen || publishOpen || !opener || opener.isConnected) return
    dialogOpener.current = null
    // A catalog refresh can remove the opener after the dialog has restored focus.
    if (document.activeElement === document.body) searchInputRef.current?.focus({ preventScroll: true })
  }, [data, dialogOpen, addManyOpen, reviewOpen, publishOpen])
  const total = stringsResult.data?.total ?? 0
  const lastPage = Math.max(1, Math.ceil(total / search.page_size))
  const pageOutOfRange =
    !search.saved_string && stringsResult.isSuccess && !stringsResult.isPlaceholderData && search.page > lastPage

  useEffect(() => {
    if (!pageOutOfRange || stringsResult.fetchStatus !== 'idle') return
    void navigate({ replace: true, search: (prev) => ({ ...prev, page: lastPage }) })
  }, [pageOutOfRange, lastPage, stringsResult.fetchStatus, navigate])

  const reviewGenerating =
    proposeMut.isPending ||
    (Boolean(proposalJobId) && proposalJobQuery.data?.status !== 'failed')
  const reviewError =
    proposeMut.error instanceof Error
      ? proposeMut.error.message
      : proposalJobQuery.data?.status === 'failed'
        ? proposalJobQuery.data.error ?? 'Translation job failed'
        : null
  const hasActiveFilters = hasActiveStringFilters(search)
  const emptyCopy = catalogEmptyCopy(Boolean(search.batch_id), hasActiveFilters)
  const selection = useBatchSelection(projectId, rowSelection, data, selectionSnapshot)
  const selectedList = selection.ids
  const selectedCount = selectedList.length
  const actionIds = selection.actions
  const selectionChecked = selectedCount > 0 && selectedCount === total &&
    data.every((entry) => rowSelection[entry.id])
  const selectionDisabled = selectingAll || batchMut.isPending || stringsResult.isPlaceholderData

  const toggleAllSelection = useCallback(async (checked: boolean) => {
    if (!checked) {
      clearSelection()
      return
    }
    if (selectionDisabled || selectAllRequest.current || data.length === 0) return
    if (search.saved_string) {
      setSelectionSnapshot(null)
      setRowSelection(Object.fromEntries(data.map(({ id }) => [id, true])))
      return
    }

    const controller = new AbortController()
    const { signal } = controller
    selectAllRequest.current = controller
    setSelectingAll(true)
    try {
      const entries = await stringsApi.selection(projectId, { filter: searchToBatchFilter(search) }, signal)
      if (signal.aborted) return
      const ids = entries.map(({ id }) => id).sort()
      qc.setQueryData(queryKeys.projects.strings.selection(projectId, ids), entries)
      setSelectionSnapshot(ids.length ? ids : null)
      setRowSelection(Object.fromEntries(ids.map((id) => [id, true])))
    } catch {
      if (!signal.aborted) toast.error('Could not select all matching strings. Try again.')
    } finally {
      if (selectAllRequest.current === controller) {
        selectAllRequest.current = null
        setSelectingAll(false)
      }
    }
  }, [clearSelection, data, projectId, qc, search, selectionDisabled, toast])

  const columns = useMemo(() => getStringColumns(locales), [locales])
  const pagination = useMemo<PaginationState>(
    () => ({ pageIndex: search.page - 1, pageSize: search.page_size }),
    [search.page, search.page_size],
  )
  const tableMeta = useMemo(
    () => ({
      projectId,
      onEdit: (entry: StringEntry, opener: HTMLElement | null) => openEditor(entry, opener),
      onHistory: (entry: StringEntry, opener: HTMLElement | null) => openEditor(entry, opener, 'history'),
      onRefresh: invalidateStrings,
      onPublishPreview: (entry: StringEntry, opener?: HTMLElement | null) =>
        requestPublishPreview({ string_ids: [entry.id] }, opener ?? null),
      catalogSort: catalogSortSearch,
      onCatalogSortToggle: handleCatalogSortToggle,
      selectionChecked: selectionChecked || (selectedCount > 0 && 'indeterminate' as const),
      selectionDisabled,
      selectingAll,
      onToggleAllSelection: toggleAllSelection,
    }),
    [
      projectId,
      openEditor,
      requestPublishPreview,
      invalidateStrings,
      catalogSortSearch,
      handleCatalogSortToggle,
      selectedCount,
      selectionChecked,
      selectionDisabled,
      selectingAll,
      toggleAllSelection,
    ],
  )

  const catalogSortListError =
    stringsResult.isError &&
    stringsResult.error instanceof ApiError &&
    stringsResult.error.status === 400 &&
    Boolean(rawSearch.sort || rawSearch.order)

  const catalogRefetchingEmpty =
    stringsResult.isFetching &&
    !catalogLoading &&
    data.length === 0 &&
    !search.batch_id

  const batchPageLoading = Boolean(search.batch_id && stringsResult.isPlaceholderData)
  const catalogDisplayLoading = catalogLoading || catalogSortListError || catalogRefetchingEmpty || pageOutOfRange || batchPageLoading
  const tourReady = modulesResult.isFetched && !catalogDisplayLoading

  const table = useReactTable({
    data,
    columns,
    state: { pagination, rowSelection, columnVisibility, sorting },
    initialState: { columnPinning: STRING_COLUMN_PINNING },
    enableColumnPinning: true,
    onRowSelectionChange: (updater) => {
      const next = typeof updater === 'function' ? updater(rowSelection) : updater
      if (Object.keys(next).length === 0) setSelectionSnapshot(null)
      setRowSelection(next)
    },
    onColumnVisibilityChange: setColumnVisibility,
    onPaginationChange: (updater) => {
      const next = typeof updater === 'function' ? updater(pagination) : updater
      startTransition(() => {
        navigate({
          search: (prev) => ({
            ...prev,
            page: next.pageIndex + 1,
            page_size: next.pageSize,
          }),
        })
      })
    },
    getRowId: (row) => row.id,
    getCoreRowModel: getCoreRowModel(),
    enableSorting: true,
    enableMultiSort: false,
    manualSorting: true,
    enableRowSelection: true,
    manualPagination: true,
    autoResetPageIndex: false,
    pageCount: lastPage,
    rowCount: total,
    meta: tableMeta,
  })

  function runSelectedAction(action: BatchAction, payload?: Record<string, unknown>) {
    if (!selection.ready || selectingAll || batchMut.isPending || actionIds[action].length === 0) return
    batchMut.mutate({
      request: { action, string_ids: actionIds[action], payload },
      selectedCount,
    })
  }

  useEffect(() => {
    if (selectedCount === 0 && !selectingAll) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      if (event.defaultPrevented) return
      if (document.querySelector('[data-slot="alert-dialog-content"], [data-slot="dialog-content"]')) return
      if (
        dialogOpen ||
        reviewOpen ||
        publishOpen ||
        showMoveModule ||
        showAddTags ||
        deleteConfirm ||
        unpublishConfirm
      ) return
      clearSelection()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectedCount, selectingAll, clearSelection, dialogOpen, reviewOpen, publishOpen, showMoveModule, showAddTags, deleteConfirm, unpublishConfirm])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      if (document.querySelector('[data-slot="alert-dialog-content"], [data-slot="dialog-content"]')) return
      event.preventDefault()
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const unpublishCopy = unpublishConfirmCopy(actionIds.unpublish.length, selectedCount)
  const selectedReleased = selection.entries.some(
    (entry) => !entry.deleted && !entry.pending_delete && (entry.status === 'public' || entry.released),
  )
  const publishPreview = useMemo(
    () => (publishEntries ? buildPublishPreview(publishEntries) : null),
    [publishEntries],
  )

  function openReviewPublishPreview(opener?: HTMLElement | null) {
    if (selectingAll) return
    if (selectedCount > 0) {
      requestPublishPreview({ string_ids: selectedList }, opener ?? null)
      return
    }
    const source = reviewPublishSource([], searchToBatchFilter(search))
    if ('entries' in source) {
      requestPublishPreview({ string_ids: source.entries.map((entry) => entry.id) }, opener ?? null)
      return
    }
    requestPublishPreview({ filter: source.filter }, opener ?? null)
  }

  function openSelectedPublishPreview(opener?: HTMLElement | null) {
    requestPublishPreview({ string_ids: selectedList }, opener ?? null)
  }

  function closePublishPreview() {
    if (batchMut.isPending) return
    publishPreviewRequestId.current += 1
    resetPublishPreviewState({ close: true, clearScope: true })
  }

  function confirmPublishPreview() {
    const scope = publishRequestRef.current
    const effectiveCounts = publishCounts ?? publishPreview?.counts ?? null
    if (!scope || !publishFingerprint || !effectiveCounts) return
    const publishableCount = countPublishableChanges(effectiveCounts)
    if (publishableCount === 0) return
    const scopeTotal =
      effectiveCounts.new +
      effectiveCounts.update +
      effectiveCounts.removal +
      effectiveCounts.noop
    batchMut.mutate({
      request: publishConfirmRequest(scope, publishFingerprint),
      selectedCount: scopeTotal || publishEntries?.length || publishableCount,
    })
  }

  function clearAllFilters() {
    setSearchInput('')
    navigate({
      search: {
        page: 1,
        page_size: search.page_size,
        sort: rawSearch.sort,
        order: rawSearch.order,
      },
    })
  }

  const catalogTelemetry = `${total} string${total === 1 ? '' : 's'} · ${locales.length} target language${locales.length === 1 ? '' : 's'}`

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-tour-ready={tourReady ? 'strings' : undefined}
    >
      <div className="relative shrink-0 overflow-hidden bg-card/75 horizon-b">
        <div
          aria-hidden="true"
          className="galley-grid pointer-events-none absolute inset-0 opacity-35"
        />
        <div className="relative flex flex-col gap-3 px-4 py-3 sm:px-6">
          <PageHeader
            title="Strings"
            badge={
              <span className="inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-background/85 px-2.5 py-0.5 font-mono text-2xs font-normal tabular-nums text-muted-foreground shadow-2xs">
                {catalogTelemetry}
              </span>
            }
            actions={
              <div className="flex flex-wrap items-center gap-2 justify-start sm:justify-end w-full sm:w-auto">
                <div
                  role="group"
                  aria-label="Row density"
                  className="hidden sm:inline-flex h-8 items-center rounded-lg border border-border/80 bg-background/85 p-0.5 shadow-2xs"
                >
                  <Tooltip delayDuration={250}>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        aria-label="Comfortable density"
                        aria-pressed={density === 'comfortable'}
                        onClick={() => updateDensity('comfortable')}
                        className={cn(
                          'focus-ring inline-flex h-6.5 items-center justify-center rounded-md px-2 transition-colors',
                          density === 'comfortable'
                            ? 'bg-accent text-accent-foreground'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        <Rows3 className="size-3.5" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>Comfortable rows</TooltipContent>
                  </Tooltip>
                  <Tooltip delayDuration={250}>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        aria-label="Compact density"
                        aria-pressed={density === 'compact'}
                        onClick={() => updateDensity('compact')}
                        className={cn(
                          'focus-ring inline-flex h-6.5 items-center justify-center rounded-md px-2 transition-colors',
                          density === 'compact'
                            ? 'bg-accent text-accent-foreground'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        <Rows4 className="size-3.5" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>Compact rows</TooltipContent>
                  </Tooltip>
                </div>

                <DataTableViewOptions
                  table={table}
                  className="bg-background/85 shadow-2xs"
                />

                <Separator orientation="vertical" className="hidden h-5 sm:block text-border/60" />

                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs font-medium gap-1.5 px-2.5 rounded-lg border-border/80 bg-background/85 text-foreground hover:bg-muted/60 transition-colors shadow-2xs"
                  onClick={(event) => {
                    dialogOpener.current = event.currentTarget
                    reviewRequestRef.current = search.saved_string
                      ? { ...createMissingReviewRequest({}, locales), scope: 'strings', string_ids: [search.saved_string] }
                      : createMissingReviewRequest(search, locales)
                    setProposalItems([])
                    setProposalJobId(null)
                    setProposalsReady(false)
                    setReviewPage(1)
                    setReviewTotal(0)
                    setReviewOpen(true)
                    requestMissingPage(1)
                  }}
                  disabled={missingMut.isPending || reviewOpen}
                >
                  {missingMut.isPending ? (
                    <Spinner data-icon="inline-start" className="size-3.5" />
                  ) : (
                    <Wand2 data-icon="inline-start" className="size-3.5 text-muted-foreground" />
                  )}
                  Translate missing
                </Button>

                <Separator orientation="vertical" className="hidden h-5 sm:block text-border/60" />

                <AddStringMenu
                  className="h-8 text-xs font-medium gap-1.5 px-3 rounded-lg shadow-xs hover:shadow-sm transition-all"
                  onAddSingle={(opener) => openEditor(null, opener)}
                  onAddMany={openAddMany}
                />
              </div>
            }
          />
          <div
            role="group"
            aria-label="Quick views"
            className="inline-flex w-fit max-w-full flex-wrap items-center gap-1 rounded-xl border border-border/80 bg-muted/55 p-1 shadow-2xs"
          >
            {[
              {
                id: 'all',
                label: 'All strings',
                active: !search.deleted && !search.missing_any && !search.missing_locale && !search.complete_locale && !search.has_unpublished_changes && !search.status && !search.pending_delete && !search.never_published,
                onSelect: () =>
                  setFilter({
                    status: undefined,
                    has_unpublished_changes: undefined,
                    pending_delete: undefined,
                    never_published: undefined,
                    deleted: undefined,
                    missing_any: undefined,
                    missing_locale: undefined,
                    complete_locale: undefined,
                  }),
              },
              {
                id: 'missing',
                label: 'Missing translations',
                active: Boolean(search.missing_any) && !hasOtherTranslationFilter && !hasOtherStatusFilter && !search.has_unpublished_changes && !search.deleted,
                onSelect: () =>
                  setFilter({
                    missing_any: true,
                    missing_locale: undefined,
                    complete_locale: undefined,
                    has_unpublished_changes: undefined,
                    status: undefined,
                    pending_delete: undefined,
                    never_published: undefined,
                    deleted: undefined,
                  }),
              },
              {
                id: 'pending',
                label: 'Needs publish',
                count: pendingCount,
                active: Boolean(search.has_unpublished_changes) && !hasOtherStatusFilter && !search.missing_any && !hasOtherTranslationFilter && !search.deleted,
                onSelect: () =>
                  setFilter({
                    has_unpublished_changes: true,
                    status: undefined,
                    pending_delete: undefined,
                    never_published: undefined,
                    missing_any: undefined,
                    missing_locale: undefined,
                    complete_locale: undefined,
                    deleted: undefined,
                  }),
              },
              {
                id: 'deleted',
                label: 'Deleted',
                active: Boolean(search.deleted) && !hasOtherStatusFilter && !search.has_unpublished_changes && !search.missing_any && !hasOtherTranslationFilter,
                onSelect: () =>
                  setFilter({
                    deleted: true,
                    status: undefined,
                    has_unpublished_changes: undefined,
                    pending_delete: undefined,
                    never_published: undefined,
                    missing_any: undefined,
                    missing_locale: undefined,
                    complete_locale: undefined,
                  }),
              },
            ].map((lens) => (
              <button
                key={lens.id}
                type="button"
                aria-pressed={lens.active}
                onClick={lens.onSelect}
                className={cn(
                  'focus-ring inline-flex h-7 items-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-all duration-200 ease-drift',
                  lens.active
                    ? 'bg-card text-foreground shadow-xs ring-1 ring-border/80'
                    : 'text-muted-foreground hover:bg-background/60 hover:text-foreground',
                )}
              >
                <span>{lens.label}</span>
                {typeof lens.count === 'number' && lens.count > 0 ? (
                  <span
                    className={cn(
                      'rounded-full px-1.5 py-0 font-mono text-3xs font-semibold tabular-nums',
                      lens.active
                        ? 'bg-accent text-accent-foreground'
                        : 'bg-muted text-muted-foreground',
                    )}
                  >
                    {lens.count}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
          <StringsFilters
            search={search}
            searchInput={searchInput}
            searchInputRef={searchInputRef}
            modules={modules}
            tags={tags}
            locales={locales}
            onSearchInputChange={setSearchInput}
            onFilter={setFilter}
            onReviewPublish={
              search.has_unpublished_changes ? openReviewPublishPreview : undefined
            }
            onClear={clearAllFilters}
          />
        </div>
      </div>

      <div
        className="relative min-h-0 flex-1 bg-card"
        data-tour={data.length > 0 ? 'grid' : undefined}
      >
        {catalogDisplayLoading ? (
          <StringsTableSkeleton localeCount={locales.length} />
        ) : stringsResult.isError ? (
          <div className="flex h-full min-h-48 items-center justify-center galley-grid p-6">
            <EmptyState
              title="Could not load strings"
              description="Failed to load strings. Check your connection and try refreshing the page."
              action={
                <Button variant="outline" size="sm" onClick={() => { void stringsResult.refetch() }}>
                  Retry
                </Button>
              }
            />
          </div>
        ) : data.length === 0 ? (
          <div className="flex h-full min-h-72 items-center justify-center galley-grid p-6">
            <EmptyState
              icon={hasActiveFilters ? <SearchX /> : <AlignLeft />}
              title={emptyCopy.title}
              description={emptyCopy.description}
              action={
                !hasActiveFilters ? (
                  <AddStringMenu
                    size="default"
                    align="center"
                    onAddSingle={(opener) => openEditor(null, opener)}
                    onAddMany={openAddMany}
                  />
                ) : (
                  <Button variant="outline" size="sm" onClick={clearAllFilters}>
                    Clear filters
                  </Button>
                )
              }
            />
          </div>
        ) : (
          <DataTable
            table={table}
            regionLabel="Strings catalog"
            density={density}
            bottomSpacer={selectedCount > 0}
            focusRowId={stringsResult.isPlaceholderData ? undefined : search.saved_string}
            focusRowRef={savedRow}
            getRowClassName={(row) => releaseRowClassName(releaseState(row.original))}
            onRowClick={(row, event) => {
              const target = event.target as HTMLElement
              if (target.closest('button, input, [role="checkbox"], [role="switch"], [role="radio"], [role="menuitem"], a')) return
              openEditor(row.original, event.currentTarget)
            }}
          />
        )}

        {selectedCount > 0 ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 z-30 flex justify-center px-3 sm:px-6">
            <div className="pointer-events-auto max-w-full">
              <BatchActionBar
                selectedCount={selectedCount}
                visible={selectedCount > 0}
                pending={batchMut.isPending}
                actions={actionIds}
                checking={selectingAll || selection.checking}
                selectionError={selection.error}
                onRetry={() => { void selection.retry() }}
                modules={modules}
                tags={tags}
                onPublish={openSelectedPublishPreview}
                onUnpublish={() => setUnpublishConfirm(true)}
                onMove={() => setShowMoveModule(true)}
                onAddTags={() => setShowAddTags(true)}
                onDelete={() => setDeleteConfirm(true)}
                onDiscardChanges={() => runSelectedAction('discard_changes')}
                onDiscardDelete={() => runSelectedAction('discard_delete')}
                onRestore={() => runSelectedAction('restore')}
                onRestoreLastEdit={() => setRestoreLastConfirm(true)}
                onClear={clearSelection}
              />
            </div>
          </div>
        ) : null}
      </div>

      {total > 0 && search.page <= lastPage && (!catalogDisplayLoading || batchPageLoading) ? (
        <div data-strings-pagination className="shrink-0 border-t border-border/80 bg-card/95 px-4 backdrop-blur-xs sm:px-6">
          <DataTablePagination table={table} />
        </div>
      ) : null}

      {dialogOpen && (
        <Suspense fallback={null}>
          <StringFormDialog
            key={`${dialogEntry?.id ?? 'new'}-${dialogTab}`}
            projectId={projectId}
            entry={dialogEntry}
            modules={modules}
            tags={tags}
            targetLocales={locales}
            onClose={closeEditor}
            onCloseAutoFocus={restoreDialogFocus}
            initialTab={dialogTab}
            onSuccess={invalidateStrings}
            onSaved={savedString}
          />
        </Suspense>
      )}

      <AddManyStringsDialog
        open={addManyOpen}
        projectId={projectId}
        project={project}
        modules={modules}
        tags={tags}
        onClose={() => setAddManyOpen(false)}
        onCloseAutoFocus={restoreDialogFocus}
        onSuccess={invalidateStrings}
        onViewBatch={(batchId) => showChangedBatch(batchId)}
      />

      <TranslateReviewDialog
        open={reviewOpen}
        projectId={projectId}
        onCloseAutoFocus={restoreDialogFocus}
        loadingQueue={missingMut.isPending}
        savedBatch={savedReviewBatch}
        noChanges={saveMut.data?.translated_count === 0 && saveMut.data.published_count === 0}
        onViewSavedBatch={(batchId) => {
          resetReview()
          showChangedBatch(batchId, 'translate')
        }}
        onRetryQueue={missingMut.isError ? () => loadMissingPage(missingMut.variables.request.page ?? 1) : undefined}
        generating={reviewGenerating}
        saving={saveMut.isPending ? saveMut.variables?.action ?? null : null}
        generated={proposalsReady}
        error={reviewError}
        loadedItems={loadedReviewItems}
        items={proposalItems}
        sourceConflicts={applySourceConflicts}
        recoveryMessage={recoveryMessage}
        onRegenerate={(items) => {
          setProposalItems(items)
          setRecoveryMessage(null)
          setProposalJobId(null)
          const ids = applySourceConflicts.map((item) => item.string_id)
          regenerationIds.current = ids
          proposeMut.mutate({
            scope: 'strings',
            string_ids: ids,
            locales,
          })
        }}
        onRemoveFromReview={(items, stringId) => {
          setProposalItems(items.filter((item) => item.string_id !== stringId))
          setApplySourceConflicts((prev) => prev.filter((item) => item.string_id !== stringId))
          setRecoveryMessage(null)
          setProposalJobId(null)
          regenerationIds.current = null
          proposeMut.reset()
        }}
        page={reviewPage}
        pageSize={reviewPageSize}
        total={reviewTotal}
        progress={proposalJobQuery.data?.progress}
        onPageChange={loadMissingPage}
        onClose={closeReview}
        onTranslate={(items) => {
          setProposalItems(items)
          setProposalJobId(null)
          regenerationIds.current = null
          setRecoveryMessage(null)
          proposeMut.mutate({
            scope: 'strings',
            string_ids: items.map((item) => item.string_id),
            locales,
            exclude_cells: excludedMemoryCells(items),
          })
        }}
        onSaveDraft={(items) => {
          saveMut.mutate({ action: 'draft', items, payload: reviewedPayloadFromDrafts(items) })
        }}
        onReviewPublish={(items) => {
          // Freeze membership, values, and baseline; later edits need a new review.
          requestPublicationReview(reviewedPayloadFromDrafts(items))
        }}
        reviewing={publishReview !== null}
        reviewLoading={reviewMut.isPending}
        publishReview={publishReview?.review.items ?? null}
        onBackToEdit={() => {
          if (saveMut.isPending) return
          reviewRequestId.current += 1
          reviewMut.reset()
          setPublishReview(null)
        }}
        onPublish={() => {
          const frozen = publishReview
          if (!frozen || reviewMut.isPending) return
          saveMut.mutate({ action: 'publish', payload: frozen.payload, fingerprint: frozen.review.fingerprint })
        }}
      />

      <PublishPreviewDialog
        open={publishOpen}
        preview={publishPreview}
        counts={publishCounts}
        total={publishTotal}
        page={publishPage}
        pageSize={PUBLISH_PREVIEW_PAGE_SIZE}
        loading={previewMut.isPending && publishEntries == null}
        pageLoading={previewMut.isPending && publishEntries != null}
        confirming={batchMut.isPending && publishOpen}
        activeKind={publishKind}
        onPageChange={handlePublishPageChange}
        onKindChange={handlePublishKindChange}
        onClose={closePublishPreview}
        onCloseAutoFocus={restoreDialogFocus}
        onConfirm={confirmPublishPreview}
      />

      <BatchMoveDialog
        open={showMoveModule}
        onClose={() => setShowMoveModule(false)}
        modules={modules}
        onSelect={(moduleId) =>
          runSelectedAction('move_module', { module_id: moduleId })
        }
        isLoading={batchMut.isPending}
      />

      <BatchTagDialog
        open={showAddTags}
        onClose={() => setShowAddTags(false)}
        tags={tags}
        onApply={(tagId) =>
          runSelectedAction('add_tags', { tag_ids: [tagId] })
        }
        isLoading={batchMut.isPending}
      />

      <ConfirmDialog
        open={unpublishConfirm}
        onClose={() => setUnpublishConfirm(false)}
        onConfirm={() =>
          runSelectedAction('unpublish')
        }
        title={unpublishCopy.title}
        description={unpublishCopy.description}
        confirmLabel={unpublishCopy.confirmLabel}
        confirmDisabled={!selection.ready || actionIds.unpublish.length === 0}
        variant="default"
        isLoading={batchMut.isPending}
      />

      <ConfirmDialog
        open={deleteConfirm}
        onClose={() => setDeleteConfirm(false)}
        onConfirm={() =>
          runSelectedAction('delete')
        }
        title={`Delete ${actionIds.delete.length} string${actionIds.delete.length === 1 ? '' : 's'}?`}
        description={
          (selectedReleased
            ? 'Published strings stay on prod until you publish the removal. Staging draft pull hides pending deletes. Never-published strings are hidden and can be restored from Deleted.'
            : 'Strings are hidden from the grid. Restore them from the Deleted filter.') +
          ' ' + batchSkippedMessage(selectedCount, actionIds.delete.length, true)
        }
        confirmLabel="Delete"
        confirmDisabled={!selection.ready || actionIds.delete.length === 0}
        isLoading={batchMut.isPending}
      />

      <ConfirmDialog
        open={restoreLastConfirm}
        onClose={() => setRestoreLastConfirm(false)}
        onConfirm={() =>
          runSelectedAction('restore_last_history')
        }
        title="Restore last edit?"
        description={`Restore the previous working copy for up to ${actionIds.restore_last_history.length} selected string${actionIds.restore_last_history.length === 1 ? '' : 's'}. Strings without edit history are skipped. Production snapshots are unchanged. ${batchSkippedMessage(selectedCount, actionIds.restore_last_history.length, true)}`}
        confirmLabel="Restore last edit"
        confirmDisabled={!selection.ready || actionIds.restore_last_history.length === 0}
        isLoading={batchMut.isPending}
      />
    </div>
  )
}
