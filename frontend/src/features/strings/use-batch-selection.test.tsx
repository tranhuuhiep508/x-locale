import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { stringsApi } from '@/lib/api/strings'
import type { StringEntry, StringSelectionEntry } from '@/lib/api/types'
import { queryKeys } from '@/lib/query-keys'
import { toStringSelectionEntry } from './batch-selection'
import { useBatchSelection } from './use-batch-selection'

vi.mock('@/lib/api/strings', () => ({
  stringsApi: { selection: vi.fn() },
}))

function entry(id: string, overrides: Partial<StringEntry> = {}): StringEntry {
  return {
    id, key: id, source_text: 'Source', description: null,
    status: 'public', pending_delete: false, deleted_at: null,
    has_unpublished_changes: false, published_at: '2026-01-01T00:00:00Z',
    published_key: id, published_source_text: 'Source',
    published_module_id: null, published_module_slug: null,
    module_id: null, module_slug: null, tags: [], translations: [],
    created_at: null, created_by_type: null, created_by_label: null,
    updated_at: null, updated_by_type: null, updated_by_label: null,
    ...overrides,
  }
}

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return { client, wrapper }
}

describe('useBatchSelection', () => {
  beforeEach(() => vi.clearAllMocks())

  it('uses current-page rows without an extra request', () => {
    const { wrapper } = setup()
    const { result } = renderHook(() => useBatchSelection('p1', { pending: true }, [
      entry('pending', { pending_delete: true }),
    ]), { wrapper })
    expect(result.current.ready).toBe(true)
    expect(result.current.actions.discard_delete).toEqual(['pending'])
    expect(stringsApi.selection).not.toHaveBeenCalled()
  })

  it('loads the full selection after pagination, keeps actions blocked while loading, and updates after invalidation', async () => {
    const { client, wrapper } = setup()
    const pending = entry('pending', { pending_delete: true })
    const deleted = entry('deleted', { deleted_at: '2026-02-01T00:00:00Z' })
    let resolve!: (value: StringSelectionEntry[]) => void
    vi.mocked(stringsApi.selection).mockImplementationOnce(() =>
      new Promise((done) => { resolve = done }),
    )
    const { result, rerender } = renderHook(({ rows }) =>
      useBatchSelection('p1', { pending: true, deleted: true }, rows),
      { wrapper, initialProps: { rows: [pending, deleted] } },
    )
    expect(result.current.actions.discard_delete).toEqual(['pending'])
    rerender({ rows: [deleted] })
    expect(result.current.ready).toBe(false)
    expect(result.current.checking).toBe(true)
    await waitFor(() =>
      expect(stringsApi.selection).toHaveBeenCalledWith(
        'p1',
        { string_ids: ['deleted', 'pending'] },
        expect.any(AbortSignal),
      ),
    )
    resolve([deleted, pending].map(toStringSelectionEntry))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.actions.discard_delete).toEqual(['pending'])
    expect(result.current.actions.restore).toEqual(['deleted'])

    vi.mocked(stringsApi.selection).mockResolvedValue(
      [deleted, { ...pending, pending_delete: false }].map(toStringSelectionEntry),
    )
    await client.invalidateQueries({ queryKey: queryKeys.projects.strings.all('p1') })
    await waitFor(() => expect(result.current.actions.discard_delete).toEqual([]))
  })

  it('does not use the previous selection while a new set is loading', async () => {
    const { wrapper } = setup()
    vi.mocked(stringsApi.selection).mockResolvedValueOnce([
      toStringSelectionEntry(entry('pending', { pending_delete: true })),
    ]).mockImplementationOnce(() => new Promise(() => {}))
    const { result, rerender } = renderHook(({ selected }) =>
      useBatchSelection('p1', selected, []),
      { wrapper, initialProps: { selected: { pending: true } as Record<string, boolean> } },
    )
    await waitFor(() => expect(result.current.ready).toBe(true))
    rerender({ selected: { deleted: true } })
    expect(result.current.ready).toBe(false)
    expect(result.current.actions.discard_delete).toEqual([])
    expect(result.current.entries).toEqual([])
  })

  it('blocks actions on an off-page read error and supports retry', async () => {
    const { wrapper } = setup()
    vi.mocked(stringsApi.selection).mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce([toStringSelectionEntry(entry('live'))])
    const { result } = renderHook(() => useBatchSelection('p1', { live: true }, []), { wrapper })
    await waitFor(() => expect(result.current.error).toBe(true))
    expect(result.current.ready).toBe(false)
    await result.current.retry()
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.error).toBe(false)
  })

  it('loads more than one catalog page in a single selection request', async () => {
    const { wrapper } = setup()
    const ids = Array.from({ length: 201 }, (_, index) => `id-${String(index).padStart(3, '0')}`)
    const selected = Object.fromEntries(ids.map((id) => [id, true]))
    vi.mocked(stringsApi.selection).mockResolvedValueOnce(ids.map((id) => toStringSelectionEntry(entry(id))))
    const { result } = renderHook(() => useBatchSelection('p1', selected, []), { wrapper })
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(stringsApi.selection).toHaveBeenCalledTimes(1)
    expect(stringsApi.selection).toHaveBeenCalledWith(
      'p1', { string_ids: ids }, expect.any(AbortSignal),
    )
    expect(result.current.entries).toHaveLength(201)
  })

  it('forwards AbortSignal and discards results after the selection is cleared', async () => {
    const { client, wrapper } = setup()
    let receivedSignal: AbortSignal | undefined
    let resolve!: (value: StringSelectionEntry[]) => void
    vi.mocked(stringsApi.selection).mockImplementationOnce((_project, _body, signal) => {
      receivedSignal = signal
      return new Promise((done) => { resolve = done })
    })
    const { rerender } = renderHook(
      ({ sel }) => useBatchSelection('p1', sel, []),
      { wrapper, initialProps: { sel: { live: true } as Record<string, boolean> } },
    )
    await waitFor(() => expect(stringsApi.selection).toHaveBeenCalledTimes(1))
    expect(receivedSignal?.aborted).toBe(false)
    rerender({ sel: {} })
    expect(receivedSignal?.aborted).toBe(true)
    resolve([toStringSelectionEntry(entry('live'))])
    await Promise.resolve()
    expect(client.getQueryData(queryKeys.projects.strings.selection('p1', ['live']))).toBeUndefined()
  })
})
