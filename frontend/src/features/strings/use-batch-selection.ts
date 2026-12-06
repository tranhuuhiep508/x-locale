import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { RowSelectionState } from '@tanstack/react-table'
import { stringsApi } from '@/lib/api/strings'
import type { StringEntry } from '@/lib/api/types'
import { queryKeys } from '@/lib/query-keys'
import { batchActionSelection, toStringSelectionEntry } from './batch-selection'

/** Keep the lookup stable when individual rows are removed from a Select all snapshot. */
export function useBatchSelection(
  projectId: string,
  rowSelection: RowSelectionState,
  visibleEntries: StringEntry[],
  snapshotIds: string[] | null = null,
) {
  const ids = useMemo(
    () => Object.keys(rowSelection).filter((id) => rowSelection[id]).sort(),
    [rowSelection],
  )
  const visibleSelected = useMemo(
    () => visibleEntries.filter((entry) => rowSelection[entry.id]).map(toStringSelectionEntry),
    [visibleEntries, rowSelection],
  )
  const snapshotIdSet = useMemo(() => new Set(snapshotIds), [snapshotIds])
  const lookupIds = useMemo(() => {
    if (!snapshotIds) return ids
    const extra = ids.filter((id) => !snapshotIdSet.has(id))
    return extra.length ? [...snapshotIds, ...extra].sort() : snapshotIds
  }, [ids, snapshotIds, snapshotIdSet])
  const needsLookup = ids.length > 0 && (snapshotIds !== null || ids.length > visibleSelected.length)
  const selectedQuery = useQuery({
    queryKey: queryKeys.projects.strings.selection(projectId, lookupIds),
    queryFn: ({ signal }) => stringsApi.selection(projectId, { string_ids: lookupIds }, signal),
    enabled: needsLookup,
    retry: false,
    staleTime: 30_000,
  })
  const entries = useMemo(
    () => needsLookup ? (selectedQuery.data ?? []).filter((entry) => rowSelection[entry.id]) : visibleSelected,
    [needsLookup, selectedQuery.data, rowSelection, visibleSelected],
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
