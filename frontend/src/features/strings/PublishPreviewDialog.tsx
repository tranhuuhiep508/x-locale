import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ReviewDialogBody,
  ReviewDialogContent,
  ReviewDialogFooter,
  ReviewDialogHeader,
} from '@/components/layout/ReviewDialog'
import { CheckCircle } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DataPagination } from '@/components/ui/data-pagination'
import { Dialog, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { Spinner } from '@/components/ui/spinner'
import {
  PUBLISH_KIND_ORDER,
  PUBLISH_PREVIEW_PAGE_SIZE,
  PUBLISH_SECTION_LABEL,
  countPublishableChanges,
  previewCountLabel,
  rowsForKind,
  type PublishFieldChange,
  type PublishKind,
  type PublishPreview,
  type PublishPreviewCounts,
  type PublishPreviewRow,
} from '@/features/strings/publish-preview'
import { cn } from '@/lib/utils'

function displayText(value: string | null | undefined): string {
  const text = (value ?? '').trim()
  return text || 'empty'
}

function FieldDiff({ change }: { change: PublishFieldChange }) {
  const publishedEmpty = change.firstPublish || !(change.published ?? '').trim()
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs font-medium text-muted-foreground">{change.label}</p>
        {change.firstPublish ? <Badge variant="outline" className="text-3xs">First publish</Badge> : null}
      </div>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="eyebrow text-3xs">
            Published
          </span>
          <div className="rounded-lg border border-border/70 bg-muted/40 p-2.5">
            <p
              className={cn(
                'min-w-0 text-xs whitespace-pre-wrap wrap-anywhere',
                publishedEmpty && 'italic text-muted-foreground',
                change.field === 'key' || change.field === 'module'
                  ? 'font-mono text-xs break-all'
                  : null
              )}
            >
              {displayText(change.published)}
            </p>
          </div>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <span className="eyebrow text-3xs text-primary">
            Working
          </span>
          <div className="rounded-lg border border-primary/25 bg-primary/5 p-2.5">
            <p
              className={cn(
                'min-w-0 text-xs whitespace-pre-wrap wrap-anywhere font-medium text-foreground',
                !(change.working ?? '').trim() && 'italic text-muted-foreground',
                change.field === 'key' || change.field === 'module'
                  ? 'font-mono text-xs break-all'
                  : null
              )}
            >
              {displayText(change.working)}
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}

function WorkingOnlyFields({ fields }: { fields: PublishFieldChange[] }) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-primary/20 bg-primary/5 p-3">
      {fields.map((change) => (
        <div key={change.field} className="grid gap-1 sm:grid-cols-[5.5rem_minmax(0,1fr)]">
          <p className="eyebrow text-3xs">
            {change.label}
          </p>
          <p
            className={cn(
              'min-w-0 text-xs whitespace-pre-wrap wrap-anywhere text-foreground',
              change.field === 'key' || change.field === 'module'
                ? 'font-mono text-xs break-all'
                : null
            )}
          >
            {displayText(change.working)}
          </p>
        </div>
      ))}
    </div>
  )
}

function PreviewRow({ row }: { row: PublishPreviewRow }) {
  return (
    <li className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/80 bg-card p-4 shadow-2xs">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <code className="font-mono text-xs break-all rounded bg-muted/60 px-1.5 py-0.5 text-muted-foreground" translate="no">
          {row.key}
        </code>
        {row.moduleSlug ? (
          <span className="font-mono text-2xs break-all rounded border border-border/70 px-1.5 py-0.5 text-muted-foreground">
            {row.moduleSlug}
          </span>
        ) : null}
        {row.kind !== 'update' ? (
          <span className="text-xs text-muted-foreground">{row.summary}</span>
        ) : null}
      </div>
      {row.kind === 'update' ? (
        <div className="flex min-w-0 flex-col gap-3.5 border-t border-border/60 pt-3">
          {row.fields.map((change) => (
            <FieldDiff key={change.field} change={change} />
          ))}
        </div>
      ) : null}
      {row.kind === 'new' ? <WorkingOnlyFields fields={row.fields} /> : null}
    </li>
  )
}

function Section({
  kind,
  rows,
  totalCount,
}: {
  kind: PublishKind
  rows: PublishPreviewRow[]
  totalCount?: number
}) {
  if (rows.length === 0) return null
  return (
    <section className="flex flex-col gap-2.5" aria-label={PUBLISH_SECTION_LABEL[kind]}>
      <div className="flex items-center gap-2">
        <h3 className="eyebrow">
          {PUBLISH_SECTION_LABEL[kind]}
        </h3>
        <Badge variant="secondary" className="font-mono text-2xs tabular-nums">
          {totalCount ?? rows.length}
        </Badge>
      </div>
      <ul className="flex flex-col gap-2.5">
        {rows.map((row) => (
          <PreviewRow key={row.id} row={row} />
        ))}
      </ul>
    </section>
  )
}

export function PublishPreviewContent({
  preview,
  counts,
  pageSize = PUBLISH_PREVIEW_PAGE_SIZE,
  serverPaginated = false,
  onClientPageChange,
}: {
  preview: PublishPreview
  counts?: PublishPreviewCounts | null
  pageSize?: number
  serverPaginated?: boolean
  onClientPageChange?: () => void
}) {
  const [clientState, setClientState] = useState<{ preview: PublishPreview; page: number }>({
    preview,
    page: 1,
  })
  const page = clientState.preview === preview ? clientState.page : 1
  const orderedRows = useMemo(
    () =>
      serverPaginated
        ? []
        : PUBLISH_KIND_ORDER.flatMap((kind) => rowsForKind(preview, kind)),
    [preview, serverPaginated],
  )
  const totalPages = Math.max(1, Math.ceil(orderedRows.length / pageSize))
  const activePage = Math.min(page, totalPages)

  const sections = useMemo(() => {
    if (serverPaginated) {
      return PUBLISH_KIND_ORDER.map((kind) => ({
        kind,
        rows: rowsForKind(preview, kind),
        totalCount: counts?.[kind],
      }))
    }
    const start = (activePage - 1) * pageSize
    const slice = orderedRows.slice(start, start + pageSize)
    const grouped: Record<PublishKind, PublishPreviewRow[]> = {
      new: [],
      update: [],
      removal: [],
      noop: [],
    }
    for (const row of slice) grouped[row.kind].push(row)
    return PUBLISH_KIND_ORDER.map((kind) => ({
      kind,
      rows: grouped[kind],
      totalCount: (counts ?? preview.counts)[kind],
    }))
  }, [serverPaginated, preview, counts, activePage, pageSize, orderedRows])

  return (
    <div className="flex flex-col gap-6">
      {sections.map((section) => (
        <Section
          key={section.kind}
          kind={section.kind}
          rows={section.rows}
          totalCount={section.totalCount}
        />
      ))}
      {!serverPaginated && orderedRows.length > pageSize ? (
        <DataPagination
          page={activePage}
          pageSize={pageSize}
          total={orderedRows.length}
          onPageChange={(nextPage) => {
            setClientState({ preview, page: nextPage })
            onClientPageChange?.()
          }}
        />
      ) : null}
    </div>
  )
}

export function PublishPreviewDialog({
  open,
  preview,
  counts,
  total,
  page = 1,
  pageSize = PUBLISH_PREVIEW_PAGE_SIZE,
  loading,
  pageLoading,
  confirming,
  activeKind = null,
  onPageChange,
  onKindChange,
  onClose,
  onCloseAutoFocus,
  onConfirm,
}: {
  open: boolean
  preview: PublishPreview | null
  counts?: PublishPreviewCounts | null
  total?: number
  page?: number
  pageSize?: number
  loading?: boolean
  pageLoading?: boolean
  confirming?: boolean
  activeKind?: PublishKind | null
  onPageChange?: (page: number) => void
  onKindChange?: (kind: PublishKind | null) => void
  onClose: () => void
  onCloseAutoFocus?: (event: Event) => void
  onConfirm: () => void
}) {
  const bodyRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }, [page, activeKind])

  const busy = Boolean(loading || confirming)
  const canDismiss = !confirming
  const ready = preview != null && !loading
  const effectiveCounts = counts ?? preview?.counts ?? null
  const publishable =
    ready && effectiveCounts != null && countPublishableChanges(effectiveCounts) > 0
  const totalAll = effectiveCounts
    ? effectiveCounts.new +
      effectiveCounts.update +
      effectiveCounts.removal +
      effectiveCounts.noop
    : 0
  const effectiveTotal = total ?? totalAll
  const countLabel = effectiveCounts ? previewCountLabel(effectiveCounts) : ''
  const description = !ready
    ? 'Comparing working copy to the last published snapshot…'
    : publishable
      ? countLabel
        ? `${countLabel}. Confirm publishes the working copy; Cancel leaves the catalog unchanged.`
        : 'Confirm publishes the working copy; Cancel leaves the catalog unchanged.'
      : 'Nothing in this set would change public.'

  const serverPaginated = Boolean(onPageChange)
  const populatedKinds = effectiveCounts
    ? PUBLISH_KIND_ORDER.filter((k) => effectiveCounts[k] > 0).length
    : 0
  const showKindFilters = Boolean(
    onKindChange &&
      effectiveCounts &&
      totalAll > pageSize &&
      (populatedKinds > 1 || activeKind !== null)
  )

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && canDismiss) onClose()
      }}
    >
      <ReviewDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <ReviewDialogHeader>
          <DialogTitle>Publish preview</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </ReviewDialogHeader>

        <ReviewDialogBody ref={bodyRef}>
          {loading || !preview ? (
            <div
              className="flex min-h-72 flex-col items-center justify-center gap-3 text-sm text-muted-foreground"
              aria-live="polite"
            >
              <Spinner />
              Loading publish changes…
            </div>
          ) : !publishable ? (
            <EmptyState
              title="Nothing to publish"
              description="These strings are already in sync, or are deleted and cannot be published."
            />
          ) : (
            <div className="animate-step-fade min-w-0 flex-1" aria-busy={Boolean(pageLoading)}>
              {showKindFilters && effectiveCounts && onKindChange ? (
                <div
                  className="mb-4 flex flex-wrap items-center gap-1.5"
                  role="group"
                  aria-label="Filter preview sections"
                >
                  <Button
                    type="button"
                    size="xs"
                    variant={activeKind === null ? 'default' : 'outline'}
                    disabled={busy || Boolean(pageLoading)}
                    onClick={() => onKindChange(null)}
                  >
                    All ({totalAll})
                  </Button>
                  {PUBLISH_KIND_ORDER.filter((k) => effectiveCounts[k] > 0).map((kind) => (
                    <Button
                      key={kind}
                      type="button"
                      size="xs"
                      variant={activeKind === kind ? 'default' : 'outline'}
                      disabled={busy || Boolean(pageLoading)}
                      onClick={() => onKindChange(kind)}
                    >
                      {PUBLISH_SECTION_LABEL[kind]} ({effectiveCounts[kind]})
                    </Button>
                  ))}
                </div>
              ) : null}
              <div className={cn(pageLoading && 'pointer-events-none opacity-60 transition-opacity')}>
                <PublishPreviewContent
                  preview={preview}
                  counts={effectiveCounts}
                  pageSize={pageSize}
                  serverPaginated={serverPaginated}
                  onClientPageChange={() => {
                    if (bodyRef.current) bodyRef.current.scrollTop = 0
                  }}
                />
              </div>
              {onPageChange ? (
                <DataPagination
                  page={page}
                  pageSize={pageSize}
                  total={effectiveTotal}
                  onPageChange={onPageChange}
                  disabled={busy || Boolean(pageLoading)}
                />
              ) : null}
            </div>
          )}
        </ReviewDialogBody>

        <ReviewDialogFooter>
          <Button variant="outline" onClick={onClose} disabled={!canDismiss}>
            Cancel
          </Button>
          <Button onClick={onConfirm} disabled={!publishable || busy || Boolean(pageLoading)}>
            {confirming ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <CheckCircle data-icon="inline-start" />
            )}
            Publish
          </Button>
        </ReviewDialogFooter>
      </ReviewDialogContent>
    </Dialog>
  )
}
