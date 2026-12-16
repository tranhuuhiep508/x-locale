import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useBlocker, useNavigate } from '@tanstack/react-router'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { stringsApi } from '@/lib/api/strings'
import { jobsApi, jobError } from '@/lib/api/jobs'
import type { StringEntry, TranslateProposalItem, Translation } from '@/lib/api/types'
import type { QaBaseline } from '@/features/strings/qa-issues'
import { projectQuery } from '@/lib/queries'
import { refreshProjectContent } from '@/lib/active-job'
import { useToast } from '@/lib/toast'
import { isPublishFingerprintMismatch } from '@/features/strings/publish-preview'
import { isPublishableState } from '@/features/strings/lifecycle'
import { hasTranslationEdit, translationValue } from '@/features/strings/working-copy'

import { buildBatchPublishItems, type BatchDraft } from './batch-publication'

export const BATCH_PAGE_SIZE = 50

type Draft = BatchDraft
type ProposalBaseline = {
  existing: Record<string, string>
  publishable?: boolean | null
  publishedDifferences?: Record<string, string> | null
  publishableWithoutTranslationChanges?: boolean | null
}

const message = (error: unknown) =>
  error instanceof Error ? error.message : 'Operation failed. Please retry.'

function splitCell(cell: string): [string, string] {
  const separator = cell.indexOf(':')
  return [cell.slice(0, separator), cell.slice(separator + 1)]
}

function isEntryPublishableWithDrafts(
  entry: StringEntry,
  origTrans: Map<string, Translation> | undefined,
  locales: readonly string[],
  getDraft: (entryId: string, locale: string) => Draft | undefined
): boolean {
  if (entry.state === 'deleted') return false
  if (entry.state === 'draft' || entry.state === 'deleting') return true
  if ((entry.key ?? '') !== (entry.published_key ?? '')) return true
  if ((entry.module_slug ?? '') !== (entry.published_module_slug ?? '')) return true
  if ((entry.source_text ?? '') !== (entry.published_source_text ?? '')) return true

  const checked = new Set<string>()
  if (origTrans) {
    for (const [locale, tr] of origTrans) {
      checked.add(locale)
      const working = getDraft(entry.id, locale)?.value ?? tr.value ?? ''
      if (translationValue(working) !== translationValue(tr.published_value)) return true
    }
  }
  for (const locale of locales) {
    if (checked.has(locale)) continue
    const working = getDraft(entry.id, locale)?.value ?? ''
    if (translationValue(working) !== '') return true
  }
  return false
}

export function useBatchWorkspace(projectRef: string, batchId: string) {
  const qc = useQueryClient()
  const toast = useToast()
  const navigate = useNavigate()
  const { data: project } = useQuery(projectQuery(projectRef))
  const [page, setPage] = useState(1)
  const [paginateRequests, setPaginateRequests] = useState(false)
  const [action, setAction] = useState<'translate' | 'publish' | 'draft' | 'restart' | null>(null)
  const requestPage = paginateRequests ? page : 1
  const key = ['cli-push-batch', projectRef, batchId, requestPage] as const
  const query = useQuery({
    queryKey: key,
    queryFn: () =>
      stringsApi.cliPushBatch(projectRef, batchId, {
        page: requestPage,
        page_size: BATCH_PAGE_SIZE,
      }),
    enabled: action !== 'restart',
    placeholderData: paginateRequests ? keepPreviousData : undefined,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: 'always',
    staleTime: Infinity,
  })
  const responseIsPaginated =
    query.data?.total != null && query.data.total > query.data.items.length
  // First-render actions need to accept off-page results as soon as the batch loads.
  const serverPaginated = paginateRequests || responseIsPaginated

  const [loadedEntries, setLoadedEntries] = useState<Record<string, StringEntry>>({})
  const sessionFingerprint = useRef<string | null>(null)
  const [stagedDrafts, setStagedDrafts] = useState<Record<string, Draft>>({})
  const stagedDraftsRef = useRef(stagedDrafts)
  stagedDraftsRef.current = stagedDrafts
  const [proposalBaselines, setProposalBaselines] = useState<Record<string, ProposalBaseline>>({})
  const [manualDrafts, setManualDrafts] = useState<Record<string, Draft>>({})
  const manualDraftsRef = useRef(manualDrafts)
  manualDraftsRef.current = manualDrafts
  const [qaBaselines, setQaBaselines] = useState<Record<string, QaBaseline>>({})
  const [completion, setCompletion] = useState<'draft' | 'public' | null>(null)
  const [refreshError, setRefreshError] = useState('')
  const [generationStarted, setGenerationStarted] = useState(false)
  const requested = useRef(new Set<string>())
  const [started, setStarted] = useState(false)
  const [error, setError] = useState('')
  const [stale, setStale] = useState(false)
  const [notice, setNotice] = useState('')
  const [jobId, setJobId] = useState<string | null>(null)
  const handled = useRef<string | null>(null)
  const mounted = useRef(true)
  const operation = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      qc.removeQueries({ queryKey: ['cli-push-batch', projectRef, batchId], exact: false })
    }
  }, [qc, projectRef, batchId])

  useEffect(() => {
    const data = query.data
    if (!data || query.isPlaceholderData) return
    if (stale) return
    const serverTotal = data.total ?? data.items.length
    const maxPage = Math.max(1, Math.ceil(serverTotal / BATCH_PAGE_SIZE))
    if (responseIsPaginated && !paginateRequests) {
      setPaginateRequests(true)
    }
    if (sessionFingerprint.current === null) {
      sessionFingerprint.current = data.fingerprint
    } else if (data.fingerprint !== sessionFingerprint.current) {
      if (started) {
        setStale(true)
        setError('The batch changed. Restart the workflow to review the latest content.')
        return
      }
      sessionFingerprint.current = data.fingerprint
      if (page > maxPage) {
        const clampedReady = data.page === maxPage && (data.items.length > 0 || serverTotal === 0)
        setLoadedEntries(
          clampedReady ? Object.fromEntries(data.items.map((item) => [item.id, item])) : {}
        )
        qc.removeQueries({
          queryKey: ['cli-push-batch', projectRef, batchId],
          exact: false,
        })
        if (clampedReady) {
          qc.setQueryData(['cli-push-batch', projectRef, batchId, maxPage], data)
        }
        setPage(maxPage)
        return
      }
      setLoadedEntries(Object.fromEntries(data.items.map((item) => [item.id, item])))
      qc.removeQueries({
        queryKey: ['cli-push-batch', projectRef, batchId],
        exact: false,
        predicate: (q) => q.queryKey[3] !== requestPage,
      })
      return
    }
    if (page > maxPage) {
      setPage(maxPage)
      return
    }
    setLoadedEntries((prev) => {
      let changed = false
      const next = { ...prev }
      for (const item of data.items) {
        if (next[item.id] !== item) {
          next[item.id] = item
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [
    query.data,
    query.isPlaceholderData,
    page,
    requestPage,
    responseIsPaginated,
    paginateRequests,
    started,
    stale,
    qc,
    projectRef,
    batchId,
  ])

  const locales = useMemo(
    () => (project?.target_languages ?? []).filter((l) => l !== project?.base_language),
    [project?.target_languages, project?.base_language]
  )
  const localeSet = useMemo(() => new Set(locales), [locales])

  const shouldBlock = started || (Boolean(action) && completion === null)
  const blocker = useBlocker({
    shouldBlockFn: () => shouldBlock,
    withResolver: true,
    enableBeforeUnload: shouldBlock,
  })

  // Tier 1: Base batch lookups — recomputed only when server batch data or project locales change.
  const base = useMemo(() => {
    const entriesById = new Map<string, StringEntry>()
    const translationsByEntryId = new Map<string, Map<string, Translation>>()
    const basePublishableIds = new Set<string>()
    const extraLocales = new Set<string>()
    let scannedMissing = 0

    for (const item of Object.values(loadedEntries)) {
      entriesById.set(item.id, item)
    }
    for (const item of query.data?.items ?? []) {
      entriesById.set(item.id, item)
    }

    for (const entry of entriesById.values()) {
      const trMap = new Map<string, Translation>()
      for (const tr of entry.translations) {
        trMap.set(tr.locale, tr)
        if (!localeSet.has(tr.locale)) extraLocales.add(tr.locale)
      }
      translationsByEntryId.set(entry.id, trMap)
      if (isPublishableState(entry.state)) {
        basePublishableIds.add(entry.id)
      }
      for (const locale of locales) {
        if (!trMap.get(locale)?.value.trim()) scannedMissing += 1
      }
    }

    const data = query.data
    const total = data?.total ?? data?.items.length ?? 0
    const basePublishableCount = data?.counts
      ? data.counts.new + data.counts.update + data.counts.removal
      : basePublishableIds.size
    const baseMissingCount = data?.missing_count ?? scannedMissing
    const reviewLocales = data?.review_locales
      ? [...new Set([...locales, ...data.review_locales])]
      : [...locales, ...extraLocales]

    return {
      entriesById,
      translationsByEntryId,
      basePublishableIds,
      basePublishableCount,
      baseMissingCount,
      reviewLocales,
      total,
    }
  }, [query.data, loadedEntries, locales, localeSet])

  const baseEntriesRef = useRef(base.entriesById)
  baseEntriesRef.current = base.entriesById

  // Tier 2: AI-staged overlay — recomputed only when AI proposals arrive or base changes.
  const afterStaged = useMemo(() => {
    const touchedEntries = new Set<string>()
    const changedCells = new Set<string>()
    let draftCount = 0
    let missingDelta = 0

    for (const [cell, draft] of Object.entries(stagedDrafts)) {
      const [entryId, locale] = splitCell(cell)
      if (!localeSet.has(locale)) continue
      draftCount += 1
      touchedEntries.add(entryId)
      const loadedMap = base.translationsByEntryId.get(entryId)
      const pBase = loadedMap ? undefined : proposalBaselines[entryId]
      const origValue = loadedMap
        ? (loadedMap.get(locale)?.value ?? '')
        : pBase
          ? (pBase.existing[locale] ?? '')
          : null
      if (origValue !== null) {
        if (hasTranslationEdit(draft.value, origValue)) changedCells.add(cell)
        const origEmpty = !origValue.trim()
        const nextEmpty = !draft.value.trim()
        if (origEmpty && !nextEmpty) missingDelta -= 1
        else if (!origEmpty && nextEmpty) missingDelta += 1
      } else if (draft.value.trim()) {
        changedCells.add(cell)
      }
    }

    const addedPublishable = new Set<string>()
    const removedPublishable = new Set<string>()
    for (const entryId of touchedEntries) {
      const entry = base.entriesById.get(entryId)
      if (entry) {
        const wasPub = base.basePublishableIds.has(entryId)
        const nowPub = isEntryPublishableWithDrafts(
          entry,
          base.translationsByEntryId.get(entryId),
          locales,
          (id, loc) => stagedDrafts[`${id}:${loc}`]
        )
        if (!wasPub && nowPub) addedPublishable.add(entryId)
        else if (wasPub && !nowPub) removedPublishable.add(entryId)
      } else {
        const pBase = proposalBaselines[entryId]
        if (pBase?.publishable == null) continue
        const { publishedDifferences, publishableWithoutTranslationChanges } = pBase
        // Older jobs can tell us a row was publishable, but cannot prove that
        // the proposals reverted every difference.
        if (
          pBase.publishable &&
          (publishedDifferences == null || publishableWithoutTranslationChanges !== false)
        ) {
          continue
        }

        const unstagedDifference = Object.keys(publishedDifferences ?? {}).some(
          (locale) => !localeSet.has(locale) || !stagedDrafts[`${entryId}:${locale}`]
        )
        const stagedDifference = locales.some((locale) => {
          const draft = stagedDrafts[`${entryId}:${locale}`]
          const published = publishedDifferences?.[locale] ?? pBase.existing[locale] ?? ''
          return draft !== undefined && translationValue(draft.value) !== translationValue(published)
        })
        const nowPublishable = unstagedDifference || stagedDifference
        if (!pBase.publishable && nowPublishable) addedPublishable.add(entryId)
        else if (pBase.publishable && !nowPublishable) removedPublishable.add(entryId)
      }
    }

    return {
      draftCount,
      changedCells,
      missingCount: Math.max(0, base.baseMissingCount + missingDelta),
      addedPublishable,
      removedPublishable,
      publishableCount:
        base.basePublishableCount + addedPublishable.size - removedPublishable.size,
    }
  }, [base, stagedDrafts, proposalBaselines, locales, localeSet])

  // Tier 3: Manual-edit overlay — iterates ONLY over human-edited cells (O(|manualDrafts|)).
  const manualOverlay = useMemo(() => {
    const touchedEntries = new Set<string>()
    let draftCount = afterStaged.draftCount
    let missingDelta = 0
    let hasTranslationChanges = afterStaged.changedCells.size > 0
    const revertedStagedChanges = new Set<string>()

    for (const [cell, draft] of Object.entries(manualDrafts)) {
      const [entryId, locale] = splitCell(cell)
      if (!localeSet.has(locale)) continue
      const staged = stagedDrafts[cell]
      if (!staged) draftCount += 1
      touchedEntries.add(entryId)
      const origValue = base.translationsByEntryId.get(entryId)?.get(locale)?.value ?? ''
      if (hasTranslationEdit(draft.value, origValue)) {
        hasTranslationChanges = true
      } else if (afterStaged.changedCells.has(cell)) {
        revertedStagedChanges.add(cell)
      }
      const prevValue = staged?.value ?? origValue
      const prevEmpty = !prevValue.trim()
      const nextEmpty = !draft.value.trim()
      if (prevEmpty && !nextEmpty) missingDelta -= 1
      else if (!prevEmpty && nextEmpty) missingDelta += 1
    }
    if (
      afterStaged.changedCells.size > 0 &&
      revertedStagedChanges.size === afterStaged.changedCells.size
    ) {
      hasTranslationChanges = Object.entries(manualDrafts).some(([cell, draft]) => {
        const [entryId, locale] = splitCell(cell)
        if (!localeSet.has(locale)) return false
        const origValue = base.translationsByEntryId.get(entryId)?.get(locale)?.value ?? ''
        return hasTranslationEdit(draft.value, origValue)
      })
    }

    const manualPublishableOverrides = new Map<string, boolean>()
    let publishableDelta = 0
    for (const entryId of touchedEntries) {
      const entry = base.entriesById.get(entryId)
      if (!entry) continue
      const wasAfterStagedPub = afterStaged.addedPublishable.has(entryId)
        ? true
        : afterStaged.removedPublishable.has(entryId)
          ? false
          : base.basePublishableIds.has(entryId)
      const nowPub = isEntryPublishableWithDrafts(
        entry,
        base.translationsByEntryId.get(entryId),
        locales,
        (id, loc) => manualDrafts[`${id}:${loc}`] ?? stagedDrafts[`${id}:${loc}`]
      )
      manualPublishableOverrides.set(entryId, nowPub)
      if (!wasAfterStagedPub && nowPub) publishableDelta += 1
      else if (wasAfterStagedPub && !nowPub) publishableDelta -= 1
    }

    return {
      draftCount,
      hasTranslationChanges,
      missingCount: Math.max(0, afterStaged.missingCount + missingDelta),
      manualPublishableOverrides,
      publishableCount: afterStaged.publishableCount + publishableDelta,
    }
  }, [base, afterStaged, stagedDrafts, manualDrafts, locales, localeSet])

  const totalPages = Math.max(1, Math.ceil(base.total / BATCH_PAGE_SIZE))
  const activePage = Math.min(page, totalPages)

  // Tier 4: Visible page slice — merges drafts only for the <= 50 rows on screen.
  const visibleData = useMemo(() => {
    const rawItems = query.data?.items ?? []
    const pageItems = serverPaginated
      ? rawItems
      : rawItems.slice((activePage - 1) * BATCH_PAGE_SIZE, activePage * BATCH_PAGE_SIZE)

    const visibleTranslationMaps = new Map<string, Map<string, Translation>>()
    const visible = pageItems.map((entry) => {
      const origMap = base.translationsByEntryId.get(entry.id)
      const mergedMap = new Map<string, Translation>()
      const mergedList: Translation[] = []
      const seenLocales = new Set<string>()
      const allLocales = [...(origMap?.keys() ?? []), ...locales]
      for (const locale of allLocales) {
        if (seenLocales.has(locale)) continue
        seenLocales.add(locale)
        const original = origMap?.get(locale)
        const cell = `${entry.id}:${locale}`
        const draft = manualDrafts[cell] ?? stagedDrafts[cell]
        const merged: Translation = {
          id: original?.id ?? null,
          updated_at: original?.updated_at ?? null,
          locale,
          value: draft?.value ?? original?.value ?? '',
          published_value: original?.published_value ?? null,
          confidence: draft ? draft.score : (original?.confidence ?? null),
        }
        mergedMap.set(locale, merged)
        mergedList.push(merged)
      }
      visibleTranslationMaps.set(entry.id, mergedMap)
      return { ...entry, translations: mergedList }
    })

    return { visible, visibleTranslationMaps }
  }, [query.data, serverPaginated, activePage, base.translationsByEntryId, locales, stagedDrafts, manualDrafts])

  const isPublishable = useCallback(
    (entryId: string) => {
      const manual = manualOverlay.manualPublishableOverrides.get(entryId)
      if (manual !== undefined) return manual
      if (afterStaged.addedPublishable.has(entryId)) return true
      if (afterStaged.removedPublishable.has(entryId)) return false
      return base.basePublishableIds.has(entryId)
    },
    [
      base.basePublishableIds,
      afterStaged.addedPublishable,
      afterStaged.removedPublishable,
      manualOverlay.manualPublishableOverrides,
    ]
  )

  const originalValue = useCallback(
    (entryId: string, locale: string) =>
      base.translationsByEntryId.get(entryId)?.get(locale)?.value ?? '',
    [base.translationsByEntryId]
  )

  function stage(items: TranslateProposalItem[]) {
    if (!mounted.current) return
    const members = baseEntriesRef.current
    if (
      items.some((item) => {
        const known = members.get(item.string_id)
        if (!known) return !serverPaginated
        return known.source_text !== item.source_text
      })
    ) {
      setError(
        'The source changed during translation. Restart the workflow to load the latest batch.'
      )
      setJobId(null)
      return
    }
    const currentStaged = stagedDraftsRef.current
    const currentManual = manualDraftsRef.current
    const successful = items.flatMap((item) =>
      Object.entries(item.translations)
        .filter(([locale, value]) => {
          const cell = `${item.string_id}:${locale}`
          return (
            (serverPaginated ? localeSet.has(locale) : requested.current.has(cell)) &&
            value.trim() &&
            !currentManual[cell] &&
            !currentStaged[cell]
          )
        })
        .map(([locale, value]) => ({ item, locale, value }))
    )
    const newDrafts = Object.fromEntries(
      successful.map(({ item, locale, value }) => [
        `${item.string_id}:${locale}`,
        { value, source: item.source_text, score: item.scores?.[locale] ?? null },
      ])
    )
    const nextStaged = { ...currentStaged, ...newDrafts }
    stagedDraftsRef.current = nextStaged
    setStagedDrafts(nextStaged)
    setProposalBaselines((previous) => {
      let changed = false
      const next = { ...previous }
      for (const item of items) {
        if (item.existing_translations !== undefined || item.existing_publishable !== undefined) {
          next[item.string_id] = {
            existing: item.existing_translations ?? {},
            publishable: item.existing_publishable,
            publishedDifferences: item.published_translation_differences,
            publishableWithoutTranslationChanges: item.publishable_without_translation_changes,
          }
          changed = true
        }
      }
      return changed ? next : previous
    })
    setQaBaselines((previous) => ({
      ...previous,
      ...Object.fromEntries(
        successful.map(({ item, locale, value }) => [
          `${item.string_id}:${locale}`,
          { source: item.source_text, text: value, issues: item.issues?.[locale] },
        ])
      ),
    }))
    setJobId(null)
    const staged = new Set(successful.map(({ item, locale }) => `${item.string_id}:${locale}`))
    let remaining: number
    if (serverPaginated) {
      const filled = new Set<string>()
      for (const cell of [...Object.keys(nextStaged), ...Object.keys(currentManual)]) {
        const [, loc] = splitCell(cell)
        if (localeSet.has(loc)) filled.add(cell)
      }
      remaining = Math.max(0, base.total * locales.length - filled.size)
    } else {
      remaining = [...requested.current].filter(
        (cell) => !currentManual[cell] && !currentStaged[cell] && !staged.has(cell)
      ).length
    }
    setNotice(
      remaining
        ? `${remaining} translations still need review. Retry unresolved translations or edit them manually.`
        : 'Translations are ready for review. Save as draft to keep reviewing, or publish when ready.'
    )
  }

  function edit(entry: StringEntry, locale: string, value: string) {
    if (operation.current || query.isPlaceholderData || stale || !localeSet.has(locale)) return
    setStarted(true)
    setCompletion(null)
    setNotice('')
    const next = { value, source: entry.source_text, score: null }
    const cell = `${entry.id}:${locale}`
    manualDraftsRef.current = {
      ...manualDraftsRef.current,
      [cell]: next,
    }
    setManualDrafts((previous) => ({
      ...previous,
      [cell]: next,
    }))
  }

  function handleProposalError(error: unknown) {
    if (isPublishFingerprintMismatch(error)) {
      setStale(true)
      setError('The batch changed. Restart the workflow to review the latest content.')
    } else {
      setError(message(error))
    }
  }

  const job = useQuery({
    queryKey: ['batch-translation-job', jobId],
    queryFn: () => jobsApi.get(jobId!),
    enabled: Boolean(jobId),
    refetchInterval: (current) => {
      if (current.state.status === 'error') return false
      const status = current.state.data?.status
      return status === 'completed' || status === 'failed' ? false : 1000
    },
    retry: 2,
  })
  useEffect(() => {
    const result = job.data
    if (!result || handled.current === result.id) return
    if (result.status === 'failed') {
      handled.current = result.id
      handleProposalError(jobError(result))
      setJobId(null)
    } else if (result.status === 'completed') {
      handled.current = result.id
      const items = result.result?.items
      if (Array.isArray(items)) stage(items as TranslateProposalItem[])
      else {
        setError('The translation job returned no results. Retry translation.')
        setJobId(null)
      }
    }
    // Each completed proposal job is consumed once, only while this workflow is mounted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job.data])

  const totalTargetCells = base.total * locales.length
  const remainingCount = Math.max(0, totalTargetCells - manualOverlay.draftCount)
  const unresolvedCount = generationStarted ? remainingCount : 0

  async function translate() {
    const fingerprint = sessionFingerprint.current ?? query.data?.fingerprint
    if (
      operation.current ||
      query.isPlaceholderData ||
      !fingerprint ||
      !locales.length ||
      jobId ||
      stale ||
      remainingCount <= 0
    )
      return
    const allDrafts = { ...stagedDraftsRef.current, ...manualDraftsRef.current }
    if (!serverPaginated) {
      const nextRequested = new Set<string>()
      for (const entry of query.data?.items ?? []) {
        for (const locale of locales) {
          const cell = `${entry.id}:${locale}`
          if (!allDrafts[cell]) nextRequested.add(cell)
        }
      }
      requested.current = nextRequested
      if (!requested.current.size) return
    }

    const excludeByEntry: Record<string, string[]> = {}
    for (const cell of Object.keys(allDrafts)) {
      const [id, locale] = splitCell(cell)
      if (!localeSet.has(locale)) continue
      ;(excludeByEntry[id] ??= []).push(locale)
    }

    setGenerationStarted(true)
    operation.current = true
    setAction('translate')
    setCompletion(null)
    setStarted(true)
    setError('')
    setNotice('')
    try {
      const result = await stringsApi.translateProposals(projectRef, {
        scope: 'strings',
        batch_id: batchId,
        expected_batch_fingerprint: fingerprint,
        state: 'draft,published,changed',
        overwrite: true,
        locales,
        exclude_cells: excludeByEntry,
      })
      if (!mounted.current) return
      if (result.job_id) setJobId(result.job_id)
      else stage(result.items)
    } catch (e) {
      if (mounted.current) handleProposalError(e)
    } finally {
      operation.current = false
      if (mounted.current) setAction(null)
    }
  }

  function clearDraftState() {
    stagedDraftsRef.current = {}
    manualDraftsRef.current = {}
    setStagedDrafts({})
    setProposalBaselines({})
    setManualDrafts({})
    setQaBaselines({})
  }

  async function reloadBatchPage(targetPage: number) {
    await qc.cancelQueries({ queryKey: ['cli-push-batch', projectRef, batchId], exact: false })
    const next = await stringsApi.cliPushBatch(projectRef, batchId, {
      page: targetPage,
      page_size: BATCH_PAGE_SIZE,
    })
    if (!mounted.current) return false
    const isMultiPage = next.total != null && next.total > next.items.length
    const resolvedPage = isMultiPage ? (next.page ?? targetPage) : 1
    setPaginateRequests(isMultiPage)
    setPage(resolvedPage)
    sessionFingerprint.current = next.fingerprint
    setLoadedEntries(Object.fromEntries(next.items.map((item) => [item.id, item])))
    qc.removeQueries({ queryKey: ['cli-push-batch', projectRef, batchId], exact: false })
    qc.setQueryData(['cli-push-batch', projectRef, batchId, resolvedPage], next)
    setStale(false)
    return true
  }

  async function restart() {
    if (operation.current) return
    operation.current = true
    setAction('restart')
    setPage(1)
    clearDraftState()
    setLoadedEntries({})
    setJobId(null)
    setCompletion(null)
    setGenerationStarted(false)
    requested.current.clear()
    sessionFingerprint.current = null
    setStarted(false)
    setStale(true)
    setError('')
    setRefreshError('')
    setNotice('')
    try {
      await reloadBatchPage(1)
    } catch (e) {
      if (mounted.current) setError(message(e))
    } finally {
      operation.current = false
      if (mounted.current) setAction(null)
    }
  }

  async function save(publish: boolean) {
    const snapshot = query.data
    if (
      !snapshot ||
      operation.current ||
      query.isPlaceholderData ||
      jobId ||
      stale ||
      (publish && unresolvedCount > 0)
    )
      return
    operation.current = true
    setAction(publish ? 'publish' : 'draft')
    setError('')
    const allDrafts = { ...stagedDraftsRef.current, ...manualDraftsRef.current }
    const orderedLoaded = [...base.entriesById.values()]
    try {
      const submit = publish ? stringsApi.publishCliPushBatch : stringsApi.saveCliPushBatch
      const result = await submit(projectRef, batchId, {
        fingerprint: sessionFingerprint.current || snapshot.fingerprint,
        items: buildBatchPublishItems(orderedLoaded, allDrafts, {
          includeUnlisted: serverPaginated,
        }),
      })
      refreshProjectContent(qc, projectRef)
      const published = publish && result.affected > 0
      toast.success(
        published
          ? 'Batch saved and published. Available on the next public pull or export.'
          : 'Batch saved as draft. Public translations are unchanged.',
        {
          duration: 8000,
          position: 'top-right',
          action: {
            label: 'View changes',
            onClick: () => {
              void navigate({
                to: '/projects/$projectRef/strings',
                params: { projectRef },
                search: { page: 1, batch_id: result.batch_id },
              })
            },
          },
        }
      )
      if (!mounted.current) return
      setStarted(false)
      setCompletion(published ? 'public' : 'draft')
      setGenerationStarted(false)
      setNotice('')
      setStale(true)
      try {
        if (await reloadBatchPage(requestPage)) clearDraftState()
      } catch (e) {
        if (mounted.current)
          setRefreshError(`Your changes were saved, but the batch could not refresh. ${message(e)}`)
      }
    } catch (e) {
      if (isPublishFingerprintMismatch(e)) {
        setStale(true)
        setError(
          'The batch changed. Nothing was saved. Restart the workflow to review the latest content.'
        )
      } else setError(message(e))
    } finally {
      operation.current = false
      if (mounted.current) setAction(null)
    }
  }

  return {
    project,
    query,
    batch: query.data,
    total: base.total,
    activePage,
    setPage,
    visible: visibleData.visible,
    visibleTranslationMaps: visibleData.visibleTranslationMaps,
    reviewLocales: base.reviewLocales,
    locales,
    localeSet,
    publishableCount: manualOverlay.publishableCount,
    isPublishable,
    missingCount: manualOverlay.missingCount,
    originalValue,
    hasDrafts: manualOverlay.draftCount > 0,
    hasTranslationChanges: manualOverlay.hasTranslationChanges,
    canTranslate: remainingCount > 0,
    unresolvedCount,
    edit,
    paging: query.isPlaceholderData,
    busy: Boolean(action) || Boolean(jobId),
    publishing: action === 'publish',
    savingDraft: action === 'draft',
    published: completion === 'public',
    savedAsDraft: completion === 'draft',
    refreshError,
    blocker,
    error,
    stale,
    progress:
      jobId || action === 'translate'
        ? 'Generating translations…'
        : action === 'publish'
          ? 'Saving and publishing batch…'
          : action === 'draft'
            ? 'Saving batch as draft…'
            : action === 'restart'
              ? 'Loading the latest batch…'
              : '',
    notice,
    started,
    qaBaselines,
    translate,
    publish: () => save(true),
    saveDraft: () => save(false),
    restart,
    job,
    stopJob: () => {
      handled.current = jobId
      setJobId(null)
      setNotice('Generation stopped in this workflow. Nothing was saved.')
    },
  }
}
