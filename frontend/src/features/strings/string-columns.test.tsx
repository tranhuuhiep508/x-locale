import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { stringsApi } from '@/lib/api/strings'
import type { StringEntry } from '@/lib/api/types'
import { flexRender, getCoreRowModel, useReactTable } from '@tanstack/react-table'
import { getStringColumns, PublishSwitch } from './string-columns'

const toast = {
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}

vi.mock('@/lib/toast', () => ({
  useToast: () => toast,
}))

vi.mock('@/lib/api/strings', () => ({
  stringsApi: {
    batch: vi.fn(),
  },
}))

function publicEntry(overrides: Partial<StringEntry> = {}): StringEntry {
  return {
    id: 'str-1',
    key: 'save',
    source_text: 'Lưu',
    description: null,
    state: 'published',
    status: 'public',
    pending_delete: false,
    deleted_at: null,
    has_unpublished_changes: false,
    published_at: '2026-01-01T00:00:00Z',
    published_key: 'save',
    published_source_text: 'Lưu',
    published_module_id: null,
    published_module_slug: null,
    module_id: null,
    module_slug: null,
    tags: [],
    created_at: '2026-01-01T00:00:00Z',
    created_by_type: null,
    created_by_label: null,
    updated_at: '2026-01-01T00:00:00Z',
    updated_by_type: null,
    updated_by_label: null,
    translations: [],
    ...overrides,
  }
}

function renderSwitch(entry: StringEntry = publicEntry()) {
  const onRefresh = vi.fn()
  const onPublishPreview = vi.fn()
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  const ui: ReactNode = (
    <QueryClientProvider client={queryClient}>
      <PublishSwitch
        entry={entry}
        projectId="p1"
        onRefresh={onRefresh}
        onPublishPreview={onPublishPreview}
      />
    </QueryClientProvider>
  )
  return { ...render(ui), onRefresh, onPublishPreview }
}

describe('PublishSwitch unpublish confirm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    ['draft', 'Draft', false, false],
    ['published', 'Published', true, false],
    ['changed', 'Changed', true, false],
    ['deleting', 'Deleting', true, true],
    ['deleted', 'Deleted', false, true],
  ] as const)('shows the %s state and current publication separately', (state, name, checked, locked) => {
    renderSwitch(publicEntry({
      state,
      status: state === 'draft' ? 'draft' : 'public',
      pending_delete: state === 'deleting',
      deleted_at: state === 'deleted' ? '2026-02-01T00:00:00Z' : null,
      has_unpublished_changes: ['draft', 'changed', 'deleting'].includes(state),
    }))
    const toggle = screen.getByRole('switch', { name, checked })
    expect(toggle.hasAttribute('disabled')).toBe(locked)
    expect(screen.getByText(name)).toBeTruthy()
  })

  it('Cancel leaves the string public and does not write', async () => {
    renderSwitch()

    fireEvent.click(screen.getByRole('switch', { name: 'Published' }))

    expect(await screen.findByRole('heading', { name: 'Unpublish this string?' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Unpublish this string?' })).toBeNull()
    })
    expect(stringsApi.batch).not.toHaveBeenCalled()
    expect(screen.getByRole('switch', { name: 'Published' })).toBeTruthy()
  })

  it('Confirm unpublishes and shows a success toast with a count', async () => {
    vi.mocked(stringsApi.batch).mockResolvedValue({ affected: 1, batch_id: 'b1' })
    const { onRefresh } = renderSwitch()

    fireEvent.click(screen.getByRole('switch', { name: 'Published' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Unpublish' }))

    await waitFor(() => {
      expect(stringsApi.batch).toHaveBeenCalledWith('p1', {
        action: 'unpublish',
        string_ids: ['str-1'],
      })
    })
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('Unpublished 1 string')
    })
    expect(onRefresh).toHaveBeenCalled()
  })
})

function RowActions({ entry }: { entry: StringEntry }) {
  const table = useReactTable({
    data: [entry],
    columns: getStringColumns([]),
    getCoreRowModel: getCoreRowModel(),
    meta: { projectId: 'p1' },
  })
  const actions = table.getRowModel().rows[0].getAllCells().find((cell) => cell.column.id === 'actions')!
  return flexRender(actions.column.columnDef.cell, actions.getContext())
}

describe('Row actions', () => {
  it.each([true, false])('offers publication and immediate deletion for an unpublished snapshot (edited: %s)', async (edited) => {
    const entry = publicEntry({
      state: 'draft', status: 'draft', has_unpublished_changes: edited,
      source_text: edited ? 'Lưu ngay' : 'Lưu',
    })
    render(<QueryClientProvider client={new QueryClient()}><RowActions entry={entry} /></QueryClientProvider>)
    fireEvent.keyDown(screen.getByRole('button', { name: 'Row actions' }), { key: 'Enter' })
    await screen.findByRole('menu')
    expect(screen.getByRole('menuitem', { name: 'Publish' })).toBeTruthy()
    expect(Boolean(screen.queryByRole('menuitem', { name: 'Discard changes' }))).toBe(edited)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    expect(await screen.findByRole('heading', { name: 'Delete this string?' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Queue deletion' })).toBeNull()
  })
})
