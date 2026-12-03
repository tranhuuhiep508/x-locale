import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { RowSelectionState } from '@tanstack/react-table'
import { stringsApi } from '@/lib/api/strings'
import type { StringEntry } from '@/lib/api/types'
import { queryKeys } from '@/lib/query-keys'
import { batchActionSelection } from './batch-selection'

/** Use visible rows directly; hydrate off-page selections with paged read-only requests. */
export function useBatchSelection(
  projectId: string,
  rowSelection: RowSelectionState,
  visibleEntries: StringEntry[],
) {
  const ids = useMemo(
    () => Object.keys(rowSelection).filter((id) => rowSelection[id]).sort(),
    [rowSelection],
  )
  const visibleSelected = useMemo(
    () => visibleEntries.filter((entry) => rowSelection[entry.id]),
    [visibleEntries, rowSelection],
  )
  const needsLookup = ids.length > visibleSelected.length
  const selectedQuery = useQuery({
    queryKey: queryKeys.projects.strings.selection(projectId, ids),
    queryFn: async ({ signal }) => {
      const first = await stringsApi.publishPreview(projectId, {
        string_ids: ids,
        page_size: 200,
      })
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
      const total = first.total ?? first.items.length
      if (total <= first.items.length) return first
      const pageSize = first.page_size ?? (first.items.length || 200)
      const totalPages = Math.ceil(total / pageSize)
      const byId = new Map<string, StringEntry>(first.items.map((item) => [item.id, item]))
      for (let page = 2; page <= totalPages; page += 1) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
        const next = await stringsApi.publishPreview(projectId, {
          string_ids: ids,
          page,
          page_size: pageSize,
        })
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
        for (const item of next.items) byId.set(item.id, item)
      }
      return { ...first, items: [...byId.values()] }
    },
    enabled: needsLookup,
    retry: false,
  })
  const entries = useMemo(
    () => needsLookup ? selectedQuery.data?.items ?? [] : visibleSelected,
    [needsLookup, selectedQuery.data, visibleSelected],
  )
  const actions = useMemo(() => batchActionSelection(entries), [entries])
  const ready = !needsLookup || (selectedQuery.isSuccess && !selectedQuery.isFetching)
  const error = needsLookup && selectedQuery.isError
  return {
    ids,
    entries,
    actions,
    ready,
    checking: needsLookup && selectedQuery.isFetching,
    error,
    retry: selectedQuery.refetch,
  }
}
