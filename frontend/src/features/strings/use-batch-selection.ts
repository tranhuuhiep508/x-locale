import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { RowSelectionState } from '@tanstack/react-table'
import { stringsApi } from '@/lib/api/strings'
import type { StringEntry } from '@/lib/api/types'
import { queryKeys } from '@/lib/query-keys'
import { batchActionSelection } from './batch-selection'

const SELECTION_CHUNK_SIZE = 200

/** Use visible rows directly; hydrate off-page selections in 200-ID read-only chunks. */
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
      const byId = new Map<string, StringEntry>()
      let last: Awaited<ReturnType<typeof stringsApi.publishPreview>> | undefined
      for (let i = 0; i < ids.length; i += SELECTION_CHUNK_SIZE) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
        const chunk = ids.slice(i, i + SELECTION_CHUNK_SIZE)
        const res = await stringsApi.publishPreview(
          projectId,
          { string_ids: chunk, page: 1, page_size: SELECTION_CHUNK_SIZE },
          signal,
        )
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
        last = res
        for (const item of res.items) byId.set(item.id, item)
      }
      return { ...(last ?? { fingerprint: '' }), items: [...byId.values()] }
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
