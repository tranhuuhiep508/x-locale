import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { languagesApi, modulesApi, tagsApi } from '@/lib/api/catalog'
import { projectsApi } from '@/lib/api/projects'
import { stringsApi } from '@/lib/api/strings'
import type { Project, StringEntry } from '@/lib/api/types'
import type { StringsSearch } from '@/lib/schemas'
import { stringsQuery } from '@/lib/queries'
import { toStringSelectionEntry } from './batch-selection'
import { StringsPage } from './StringsPage'

const navigate = vi.hoisted(() => vi.fn())
const toastSuccess = vi.hoisted(() => vi.fn())
const toastError = vi.hoisted(() => vi.fn())
const toastInfo = vi.hoisted(() => vi.fn())
const useSearch = vi.hoisted(() => vi.fn<() => StringsSearch>(() => ({})))
const useLocation = vi.hoisted(() => vi.fn<() => number | undefined>())

vi.mock('@tanstack/react-router', () => ({
  getRouteApi: () => ({
    useParams: () => ({ projectRef: 'demo-app' }),
    useSearch,
  }),
  useNavigate: () => navigate,
  useLocation,
  useRouter: () => ({
    navigate,
    buildLocation: () => ({ href: '/projects/demo-app/strings?saved_string=s1' }),
    state: { location: { href: '/projects/demo-app/strings' } },
  }),
}))

vi.mock('@/lib/toast', () => ({
  useToast: () => ({ success: toastSuccess, error: toastError, info: toastInfo, warning: vi.fn() }),
}))

vi.mock('@/lib/api/catalog', () => ({
  languagesApi: { list: vi.fn() },
  modulesApi: { list: vi.fn() },
  tagsApi: { list: vi.fn() },
}))

vi.mock('@/lib/api/projects', () => ({
  projectsApi: { get: vi.fn() },
}))

vi.mock('@/lib/api/strings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/strings')>()),
  stringsApi: {
    list: vi.fn(), selection: vi.fn(), get: vi.fn(), editorSave: vi.fn(), editorPreview: vi.fn(), translateMemory: vi.fn(), translateQa: vi.fn(),
    publishPreview: vi.fn(), batch: vi.fn(), pasteReview: vi.fn(), pasteSave: vi.fn(),
  },
}))

const project: Project = {
  id: 'demo-id',
  slug: 'demo-app',
  name: 'Demo App',
  base_language: 'vi',
  target_languages: ['en'],
  layout: 'modular',
  allow_duplicate_keys: false,
  string_count: 2,
  created_at: null,
  updated_at: null,
  can_change_base_language: false,
  translation_context: null,
}

const rows: StringEntry[] = [
  {
    id: 's1',
    key: 'auth.login.title',
    source_text: 'Đăng nhập',
    description: 'Modal heading',
    status: 'public',
    pending_delete: false,
    deleted_at: null,
    has_unpublished_changes: true,
    published_at: '2026-01-01T00:00:00Z',
    published_key: 'auth.login.title',
    published_source_text: 'Đăng nhập cũ',
    published_module_id: 'm1',
    published_module_slug: 'auth',
    module_id: 'm1',
    module_slug: 'auth',
    tags: [{ id: 't1', name: 'core', color: '#1F6FEB', string_count: 1 }],
    created_at: '2026-01-01T00:00:00Z',
    created_by_type: null,
    created_by_label: null,
    updated_at: '2026-01-02T00:00:00Z',
    updated_by_type: 'user',
    updated_by_label: 'Alex',
    translations: [
      {
        id: 'tr1',
        locale: 'en',
        value: 'Sign in',
        published_value: 'Sign in',
        confidence: null,
        updated_at: '2026-01-02T00:00:00Z',
      },
    ],
  },
  {
    id: 's2',
    key: 'auth.login.submit',
    source_text: 'Tiếp tục',
    description: null,
    status: 'draft',
    pending_delete: false,
    deleted_at: null,
    has_unpublished_changes: false,
    published_at: null,
    published_key: null,
    published_source_text: null,
    published_module_id: null,
    published_module_slug: null,
    module_id: 'm1',
    module_slug: 'auth',
    tags: [],
    created_at: '2026-01-01T00:00:00Z',
    created_by_type: null,
    created_by_label: null,
    updated_at: '2026-01-02T00:00:00Z',
    updated_by_type: null,
    updated_by_label: null,
    translations: [],
  },
]

let client: QueryClient

function renderPage() {
  return render(<StringsPage />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <TooltipProvider>{children}</TooltipProvider>
      </QueryClientProvider>
    ),
  })
}

beforeEach(() => {
  vi.resetAllMocks()
  window.localStorage.clear()
  useSearch.mockReturnValue({})
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.mocked(projectsApi.get).mockResolvedValue(project)
  vi.mocked(languagesApi.list).mockResolvedValue([])
  vi.mocked(modulesApi.list).mockResolvedValue([])
  vi.mocked(tagsApi.list).mockResolvedValue([])
  vi.mocked(stringsApi.list).mockResolvedValue({
    items: rows,
    total: rows.length,
    page: 1,
    page_size: 20,
  })
})

afterEach(() => {
  cleanup()
  client.clear()
  vi.unstubAllGlobals()
})

describe('StringsPage revamp', () => {
  it('displays visible catalog telemetry, module chips, and supports density toggling', async () => {
    renderPage()

    expect(await screen.findByText('2 strings · 1 target language')).toBeTruthy()
    const region = screen.getByRole('region', { name: 'Strings catalog' })
    expect(region.getAttribute('data-density')).toBe('comfortable')

    fireEvent.click(screen.getByRole('button', { name: 'Compact density' }))
    expect(region.getAttribute('data-density')).toBe('compact')
    expect(window.localStorage.getItem('x-locale:strings-density')).toBe('compact')

    fireEvent.click(screen.getByRole('button', { name: 'Comfortable density' }))
    expect(region.getAttribute('data-density')).toBe('comfortable')
    expect(window.localStorage.getItem('x-locale:strings-density')).toBe('comfortable')
  })

  it('switches quick views without retaining the previous view filter', async () => {
    useSearch.mockReturnValue({ missing_any: true })
    renderPage()
    const pending = await screen.findByRole('button', { name: 'Needs publish' })
    expect(pending.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(pending)
    const pendingSearch = navigate.mock.lastCall?.[0].search as (previous: StringsSearch) => StringsSearch
    expect(pendingSearch({ missing_any: true, page: 4 })).toMatchObject({
      missing_any: undefined,
      has_unpublished_changes: true,
      page: 1,
    })

    cleanup()
    useSearch.mockReturnValue({ has_unpublished_changes: true })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Missing translations' }))
    const missingSearch = navigate.mock.lastCall?.[0].search as (previous: StringsSearch) => StringsSearch
    expect(missingSearch({ has_unpublished_changes: true, page: 4 })).toMatchObject({
      has_unpublished_changes: undefined,
      missing_any: true,
      page: 1,
    })
  })

  it.each(['missing_locale', 'complete_locale'] as const)(
    'does not mark All strings active when %s is filtered',
    async (localeFilter) => {
      useSearch.mockReturnValue({ [localeFilter]: 'fr' })
      renderPage()
      const all = await screen.findByRole('button', { name: 'All strings' })
      expect(all.getAttribute('aria-pressed')).toBe('false')

      fireEvent.click(all)
      const nextSearch = navigate.mock.lastCall?.[0].search as (previous: StringsSearch) => StringsSearch
      expect(nextSearch({ [localeFilter]: 'fr', page: 4 })).toMatchObject({
        [localeFilter]: undefined,
        page: 1,
      })
    }
  )

  it('does not mark a quick view active while another view filter narrows it', async () => {
    useSearch.mockReturnValue({ missing_any: true, status: 'public' })
    renderPage()
    expect((await screen.findByRole('button', { name: 'Missing translations' })).getAttribute('aria-pressed')).toBe('false')

    cleanup()
    useSearch.mockReturnValue({ has_unpublished_changes: true, missing_any: true })
    renderPage()
    expect((await screen.findByRole('button', { name: /Needs publish/ })).getAttribute('aria-pressed')).toBe('false')

    cleanup()
    useSearch.mockReturnValue({ deleted: true, missing_locale: 'en' })
    renderPage()
    expect((await screen.findByRole('button', { name: 'Deleted' })).getAttribute('aria-pressed')).toBe('false')
  })

  it('supports arrow-key navigation in the Add string menu', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Add string' }))
    const first = await screen.findByRole('menuitem', { name: 'Add single string' })
    await user.keyboard('{ArrowDown}')
    await waitFor(() => expect(document.activeElement).toBe(first))
    await user.keyboard('{ArrowDown}')
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Add many' }))
    )
  })

  it('focuses the search input on "/" shortcut without hijacking input typing', async () => {
    renderPage()
    const search = await screen.findByRole('textbox', { name: 'Search strings' })
    expect(document.activeElement).not.toBe(search)

    fireEvent.keyDown(window, { key: '/' })
    expect(document.activeElement).toBe(search)
  })

  it('copies a string key without opening the edit dialog', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    renderPage()
    const copyBtn = await screen.findByRole('button', { name: 'Copy key auth.login.title' })
    fireEvent.click(copyBtn)

    expect(writeText).toHaveBeenCalledWith('auth.login.title')
    expect(screen.queryByRole('heading', { name: 'Edit string' })).toBeNull()
  })

  it('shows the floating batch action dock when rows are selected', async () => {
    renderPage()
    const checkboxes = await screen.findAllByRole('checkbox', { name: 'Select row' })
    fireEvent.click(checkboxes[0])

    expect(await screen.findByRole('toolbar', { name: 'Batch actions' })).toBeTruthy()
    await waitFor(() => {
      expect(screen.getByText('1–2 of 2')).toBeTruthy()
    })
  })

  it('keeps the selected IDs across pages and excludes deselected and newly added strings from a batch', async () => {
    const lastRow = { ...rows[1], id: 's3', key: 'auth.settings.title' }
    const matching = [...rows, ...Array.from({ length: 8 }, (_, index) => ({
      ...rows[1], id: `off-page-${index}`, key: `auth.other.${index}`,
    })), lastRow]
    let catalog = matching
    useSearch.mockReturnValue({ q: 'auth', page: 1, page_size: 10 })
    vi.mocked(stringsApi.list).mockImplementation(async (_project, { page = 1, page_size = 10 }) => ({
      items: catalog.slice((page - 1) * page_size, page * page_size),
      total: catalog.length,
      page,
      page_size,
    }))
    vi.mocked(stringsApi.selection).mockResolvedValue(matching.map(toStringSelectionEntry))
    vi.mocked(stringsApi.batch).mockResolvedValue({ affected: 10, batch_id: 'deleted-batch' })
    const view = renderPage()

    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select all matching strings' }))
    const toolbar = await screen.findByRole('toolbar', { name: 'Batch actions' })
    expect(within(toolbar).getByRole('button', { name: 'Delete' }).getAttribute('aria-description')).toContain('11 of 11')
    expect(stringsApi.selection).toHaveBeenCalledWith('demo-app', { filter: { q: 'auth' } }, expect.any(AbortSignal))

    useSearch.mockReturnValue({ q: 'auth', page: 2, page_size: 10, sort: 'key', order: 'desc' })
    view.rerender(<StringsPage />)
    await screen.findByRole('button', { name: 'Copy key auth.settings.title' })
    const row = screen.getByRole('checkbox', { name: 'Select row' })
    expect(row.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(row)
    expect(screen.getByRole('checkbox', { name: 'Select all matching strings' }).getAttribute('aria-checked')).toBe('mixed')

    catalog = [...matching, { ...rows[1], id: 'new-string', key: 'auth.new.title' }]
    useSearch.mockReturnValue({ q: 'auth', page: 1, page_size: 20 })
    view.rerender(<StringsPage />)
    await screen.findByRole('button', { name: 'Copy key auth.new.title' })
    expect(screen.getAllByRole('checkbox', { name: 'Select row', checked: true })).toHaveLength(10)
    expect(screen.getAllByRole('checkbox', { name: 'Select row', checked: false })).toHaveLength(2)
    expect(stringsApi.selection).toHaveBeenCalledTimes(1)
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete 10 strings?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(stringsApi.batch).toHaveBeenCalledWith('demo-app', {
      action: 'delete',
      string_ids: matching.filter(({ id }) => id !== 's3').map(({ id }) => id),
    }))
  })

  it('keeps the previous selection after Select all fails and lets the user retry', async () => {
    vi.mocked(stringsApi.selection)
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValueOnce(rows.map(toStringSelectionEntry))
    renderPage()

    const [first, second] = await screen.findAllByRole('checkbox', { name: 'Select row' })
    fireEvent.click(first)
    const selectAll = screen.getByRole('checkbox', { name: 'Select all matching strings' })
    fireEvent.click(selectAll)
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Could not select all matching strings. Try again.'))
    expect(first.getAttribute('aria-checked')).toBe('true')
    expect(second.getAttribute('aria-checked')).toBe('false')
    expect(selectAll.getAttribute('aria-checked')).toBe('mixed')

    fireEvent.click(selectAll)
    await waitFor(() => expect(selectAll.getAttribute('aria-checked')).toBe('true'))
    expect(second.getAttribute('aria-checked')).toBe('true')
    expect(stringsApi.selection).toHaveBeenCalledTimes(2)
  })

  it('cancels Select all when the catalog filter changes before the response', async () => {
    useSearch.mockReturnValue({ page: 1, page_size: 10 })
    vi.mocked(stringsApi.list).mockResolvedValue({ items: rows, total: 11, page: 1, page_size: 10 })
    let resolveSelection!: (entries: ReturnType<typeof toStringSelectionEntry>[]) => void
    vi.mocked(stringsApi.selection).mockImplementationOnce(() => new Promise((resolve) => { resolveSelection = resolve }))
    const view = renderPage()

    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select all matching strings' }))
    const signal = vi.mocked(stringsApi.selection).mock.calls[0][2]
    expect(signal?.aborted).toBe(false)

    useSearch.mockReturnValue({ q: 'settings', page: 1, page_size: 10 })
    view.rerender(<StringsPage />)
    expect(signal?.aborted).toBe(true)
    await act(async () => resolveSelection(rows.map(toStringSelectionEntry)))
    expect(screen.queryByRole('toolbar', { name: 'Batch actions' })).toBeNull()
    expect(screen.getByRole('checkbox', { name: 'Select all matching strings' }).getAttribute('aria-checked')).toBe('false')
  })

  it('offers Clear filters on a filtered empty state', async () => {
    useSearch.mockReturnValue({ q: 'nonexistent' })
    vi.mocked(stringsApi.list).mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      page_size: 20,
    })

    renderPage()
    const clearBtn = await screen.findByRole('button', { name: 'Clear filters' })
    fireEvent.click(clearBtn)
    expect(navigate).toHaveBeenCalledWith({
      search: {
        page: 1,
        page_size: 20,
        sort: undefined,
        order: undefined,
      },
    })
  })
})

describe('save and publish feedback', () => {
  it.each([false, true])('waits for the latest string before focusing it (page remounted: %s)', async (remount) => {
    client.setDefaultOptions({ queries: { retry: false, staleTime: 120_000 } })
    const earlier = { ...rows[0], source_text: 'Earlier saved draft' }
    const latest = { ...rows[0], source_text: 'Latest concurrent edit' }
    let resolveLatest!: (entry: StringEntry) => void
    vi.mocked(stringsApi.get).mockImplementation(() => new Promise((resolve) => { resolveLatest = resolve }))
    vi.mocked(stringsApi.editorSave).mockResolvedValue(earlier)
    vi.mocked(stringsApi.translateMemory).mockResolvedValue({ source_text: rows[0].source_text, matches: {} })
    const view = renderPage()
    fireEvent.click(await screen.findByText('Đăng nhập'))
    const dialog = await screen.findByRole('dialog', { name: 'Edit string' })
    fireEvent.change(within(dialog).getByLabelText('Source text'), { target: { value: earlier.source_text } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save as draft' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    client.setQueryData(stringsQuery('demo-app', { saved_string: earlier.id }).queryKey, {
      items: [earlier], total: 1, page: 1, page_size: 1,
    })
    if (remount) view.unmount()
    act(() => toastSuccess.mock.calls[0][1].action.onClick({ currentTarget: document.createElement('button') }))
    const navigation = navigate.mock.lastCall![0]
    useSearch.mockReturnValue(navigation.search)
    useLocation.mockReturnValue(navigation.state({}).savedStringFocus)
    if (remount) renderPage()
    else view.rerender(<StringsPage />)
    await waitFor(() => expect(stringsApi.get).toHaveBeenCalledWith('demo-app', earlier.id))
    expect(screen.queryByText(earlier.source_text)).toBeNull()
    await act(async () => resolveLatest(latest))
    const latestCell = await screen.findByText(latest.source_text)
    expect(screen.queryByText(earlier.source_text)).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(latestCell.closest('tr')))
  })

  it.each(['save_draft', 'publish'] as const)('closes the editor and preserves filters until the toast action (%s)', async (action) => {
    const search: StringsSearch = { q: 'auth', status: 'draft', module: 'm1', page: 3, page_size: 20, sort: 'key', order: 'desc' }
    useSearch.mockReturnValue(search)
    vi.mocked(stringsApi.list).mockResolvedValue({ items: rows, total: 42, page: 3, page_size: 20 })
    vi.mocked(stringsApi.editorSave).mockResolvedValue(rows[0])
    vi.mocked(stringsApi.editorPreview).mockResolvedValue({ entry: rows[0], fingerprint: 'review' })
    vi.mocked(stringsApi.translateMemory).mockResolvedValue({ source_text: rows[0].source_text, matches: {} })
    renderPage()
    fireEvent.click(await screen.findByText('Đăng nhập'))
    const dialog = await screen.findByRole('dialog', { name: 'Edit string' })
    fireEvent.change(within(dialog).getByLabelText('Source text'), { target: { value: 'Updated source' } })
    fireEvent.click(within(dialog).getByRole('button', { name: action === 'publish' ? 'Publish changes' : 'Save as draft' }))
    if (action === 'publish') fireEvent.click(await within(dialog).findByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(toastSuccess).toHaveBeenCalledTimes(1)
    expect(toastSuccess).toHaveBeenCalledWith(action === 'publish' ? 'String saved and published' : 'String saved as draft', {
      duration: 8000, action: { label: 'View changes', onClick: expect.any(Function) },
    })
    expect(navigate).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'Search strings' })).toHaveProperty('value', 'auth')
    const catalogRequests = vi.mocked(stringsApi.list).mock.calls.filter(([, params]) => params?.q === 'auth')
    expect(catalogRequests.length).toBeGreaterThanOrEqual(2)
    for (const [, params] of catalogRequests) expect(params).toMatchObject(search)
    act(() => toastSuccess.mock.calls[0][1].action.onClick({ currentTarget: document.createElement('button') }))
    expect(navigate).toHaveBeenCalledWith({
      to: '/projects/$projectRef/strings', params: { projectRef: 'demo-app' },
      search: { q: rows[0].key, saved_string: rows[0].id, page: 1, page_size: 20, sort: 'key', order: 'desc' },
      replace: false,
      state: expect.any(Function),
    })
  })

  it('adds a toast action for the published batch without changing filters', async () => {
    useSearch.mockReturnValue({ status: 'draft', page: 2, page_size: 20 })
    vi.mocked(stringsApi.list).mockResolvedValue({ items: rows, total: 22, page: 2, page_size: 20 })
    vi.mocked(stringsApi.publishPreview).mockResolvedValue({ items: [rows[0]], fingerprint: 'review' })
    vi.mocked(stringsApi.batch).mockResolvedValue({ affected: 1, batch_id: 'published-batch' })
    renderPage()
    fireEvent.click((await screen.findAllByRole('checkbox', { name: 'Select row' }))[0])
    fireEvent.click(within(screen.getByRole('toolbar', { name: 'Batch actions' })).getByRole('button', { name: 'Publish' }))
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect((within(dialog).getByRole('button', { name: 'Publish' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(toastSuccess).toHaveBeenCalledTimes(1)
    expect(navigate).not.toHaveBeenCalled()
    act(() => toastSuccess.mock.calls[0][1].action.onClick())
    const navigation = navigate.mock.calls[0][0]
    expect(navigation.params).toEqual({ projectRef: 'demo-app' })
    expect(navigation.search({ status: 'draft', page: 2, page_size: 20 }))
      .toEqual({ page: 1, page_size: 20, batch_id: 'published-batch' })
  })

  it('paginates server publish preview and confirms using the filter scope', async () => {
    useSearch.mockReturnValue({ has_unpublished_changes: true, page: 1, page_size: 20 })
    vi.mocked(stringsApi.list).mockResolvedValue({ items: rows, total: 2, page: 1, page_size: 20 })
    vi.mocked(stringsApi.publishPreview)
      .mockResolvedValueOnce({
        items: [rows[0]],
        fingerprint: 'fp-paged',
        total: 60,
        page: 1,
        page_size: 50,
        counts: { new: 35, update: 25, removal: 0, noop: 0 },
      })
      .mockResolvedValueOnce({
        items: [rows[1]],
        fingerprint: 'fp-paged',
        total: 60,
        page: 2,
        page_size: 50,
        counts: { new: 35, update: 25, removal: 0, noop: 0 },
      })
    vi.mocked(stringsApi.batch).mockResolvedValue({ affected: 60, batch_id: 'published-batch' })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Review publish changes' }))
    const dialog = await screen.findByRole('dialog', { name: 'Publish preview' })
    await waitFor(() => expect(within(dialog).getByText('1–50 of 60')).toBeDefined())
    expect(stringsApi.publishPreview).toHaveBeenNthCalledWith(1, 'demo-app', {
      filter: expect.objectContaining({ has_unpublished_changes: true }),
      page: 1,
      page_size: 50,
      order: 'kind',
    })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(within(dialog).getByText('51–60 of 60')).toBeDefined())
    expect(stringsApi.publishPreview).toHaveBeenNthCalledWith(2, 'demo-app', {
      filter: expect.objectContaining({ has_unpublished_changes: true }),
      page: 2,
      page_size: 50,
      order: 'kind',
    })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(stringsApi.batch).toHaveBeenCalledWith('demo-app', {
      action: 'publish',
      filter: expect.objectContaining({ has_unpublished_changes: true }),
      fingerprint: 'fp-paged',
    })
  })

  it('reloads page 1 and notifies when fingerprint changes during publish preview paging', async () => {
    useSearch.mockReturnValue({ has_unpublished_changes: true, page: 1, page_size: 20 })
    vi.mocked(stringsApi.list).mockResolvedValue({ items: rows, total: 2, page: 1, page_size: 20 })
    vi.mocked(stringsApi.publishPreview)
      .mockResolvedValueOnce({
        items: [rows[0]],
        fingerprint: 'fp-1',
        total: 60,
        page: 1,
        page_size: 50,
        counts: { new: 35, update: 25, removal: 0, noop: 0 },
      })
      .mockResolvedValueOnce({
        items: [rows[1]],
        fingerprint: 'fp-2',
        total: 60,
        page: 2,
        page_size: 50,
        counts: { new: 35, update: 25, removal: 0, noop: 0 },
      })
      .mockResolvedValueOnce({
        items: [rows[0]],
        fingerprint: 'fp-2',
        total: 60,
        page: 1,
        page_size: 50,
        counts: { new: 35, update: 25, removal: 0, noop: 0 },
      })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Review publish changes' }))
    const dialog = await screen.findByRole('dialog', { name: 'Publish preview' })
    await waitFor(() => expect(within(dialog).getByText('1–50 of 60')).toBeDefined())

    fireEvent.click(within(dialog).getByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(stringsApi.publishPreview).toHaveBeenCalledTimes(3))
    expect(stringsApi.publishPreview).toHaveBeenNthCalledWith(3, 'demo-app', {
      filter: expect.objectContaining({ has_unpublished_changes: true }),
      page: 1,
      page_size: 50,
      order: 'kind',
    })
    expect(toastInfo).toHaveBeenCalledWith('Working copy changed. Review the updated preview.')
  })

  it('keeps dialog open on page error, allows Cancel while paging, and uses full scope count for toast', async () => {
    useSearch.mockReturnValue({ has_unpublished_changes: true, page: 1, page_size: 20 })
    vi.mocked(stringsApi.list).mockResolvedValue({ items: rows, total: 2, page: 1, page_size: 20 })
    vi.mocked(stringsApi.publishPreview)
      .mockResolvedValueOnce({
        items: [rows[0]],
        fingerprint: 'fp-1',
        total: 100,
        page: 1,
        page_size: 50,
        counts: { new: 60, update: 10, removal: 0, noop: 30 },
      })
      .mockRejectedValueOnce(new Error('Network hiccup'))
      .mockResolvedValueOnce({
        items: [rows[0]],
        fingerprint: 'fp-1',
        total: 10,
        page: 1,
        page_size: 50,
        counts: { new: 60, update: 10, removal: 0, noop: 30 },
      })
    vi.mocked(stringsApi.batch).mockResolvedValue({ affected: 70, batch_id: 'pub-1' })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Review publish changes' }))
    const dialog = await screen.findByRole('dialog', { name: 'Publish preview' })
    await waitFor(() => expect(within(dialog).getByText('1–50 of 100')).toBeDefined())

    // Page-2 error keeps dialog open on page 1
    fireEvent.click(within(dialog).getByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Failed to load publish preview'))
    expect(screen.getByRole('dialog', { name: 'Publish preview' })).toBeDefined()
    expect(within(dialog).getByText('1–50 of 100')).toBeDefined()

    // Filter to Content updates (10) and publish -> toast reports 30 skipped out of 100 (not 10)
    fireEvent.click(within(dialog).getByRole('button', { name: /Content updates \(10\)/ }))
    await waitFor(() => expect(stringsApi.publishPreview).toHaveBeenCalledTimes(3))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(toastSuccess).toHaveBeenCalledWith(
      expect.stringContaining('30 selected strings skipped'),
      expect.any(Object),
    )

    // Cancel closes the dialog even while a page request is in flight
    vi.mocked(stringsApi.publishPreview)
      .mockResolvedValueOnce({
        items: [rows[0]],
        fingerprint: 'fp-2',
        total: 100,
        page: 1,
        page_size: 50,
        counts: { new: 60, update: 10, removal: 0, noop: 30 },
      })
      .mockImplementationOnce(() => new Promise(() => {}))
    fireEvent.click(await screen.findByRole('button', { name: 'Review publish changes' }))
    const dialog2 = await screen.findByRole('dialog', { name: 'Publish preview' })
    await waitFor(() => expect(within(dialog2).getByText('1–50 of 100')).toBeDefined())
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Next page' }))
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('resets publish preview back to All when an active kind filter empties without a fingerprint change', async () => {
    useSearch.mockReturnValue({ has_unpublished_changes: true, page: 1, page_size: 20 })
    vi.mocked(stringsApi.list).mockResolvedValue({ items: rows, total: 2, page: 1, page_size: 20 })
    vi.mocked(stringsApi.publishPreview)
      .mockResolvedValueOnce({
        items: [rows[0]],
        fingerprint: 'fp-same',
        total: 100,
        page: 1,
        page_size: 50,
        counts: { new: 40, update: 0, removal: 0, noop: 60 },
      })
      .mockResolvedValueOnce({
        items: [],
        fingerprint: 'fp-same',
        total: 0,
        page: 1,
        page_size: 50,
        counts: { new: 40, update: 0, removal: 0, noop: 0 },
      })
      .mockResolvedValueOnce({
        items: [rows[0]],
        fingerprint: 'fp-same',
        total: 40,
        page: 1,
        page_size: 50,
        counts: { new: 40, update: 0, removal: 0, noop: 0 },
      })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Review publish changes' }))
    const dialog = await screen.findByRole('dialog', { name: 'Publish preview' })
    await waitFor(() => expect(within(dialog).getByText('1–50 of 100')).toBeDefined())

    fireEvent.click(within(dialog).getByRole('button', { name: /No-op \(60\)/ }))
    await waitFor(() => expect(stringsApi.publishPreview).toHaveBeenCalledTimes(3))
    expect(stringsApi.publishPreview).toHaveBeenNthCalledWith(3, 'demo-app', {
      filter: expect.objectContaining({ has_unpublished_changes: true }),
      page: 1,
      page_size: 50,
      order: 'kind',
    })
    await waitFor(() => expect(within(dialog).getByText(rows[0].key)).toBeDefined())
  })

  it('restores keyboard focus when closing or confirming PublishPreviewDialog', async () => {
    useSearch.mockReturnValue({ status: 'draft', page: 1, page_size: 20 })
    vi.mocked(stringsApi.list).mockResolvedValue({ items: rows, total: 2, page: 1, page_size: 20 })
    vi.mocked(stringsApi.publishPreview).mockResolvedValue({ items: [rows[1]], fingerprint: 'review' })
    vi.mocked(stringsApi.batch).mockResolvedValue({ affected: 1, batch_id: 'published-batch' })
    renderPage()

    fireEvent.click((await screen.findAllByRole('checkbox', { name: 'Select row' }))[1])
    const publishTrigger = within(screen.getByRole('toolbar', { name: 'Batch actions' })).getByRole('button', { name: 'Publish' })
    fireEvent.click(publishTrigger)
    const dialog = await screen.findByRole('dialog', { name: 'Publish preview' })
    await waitFor(() => expect((within(dialog).getByRole('button', { name: 'Publish' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(publishTrigger)

    fireEvent.click(publishTrigger)
    const confirmDialog = await screen.findByRole('dialog', { name: 'Publish preview' })
    await waitFor(() => expect((within(confirmDialog).getByRole('button', { name: 'Publish' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Search strings' }))
  })

  it('preserves page_size when opening View changes from Add many', async () => {
    const user = userEvent.setup()
    useSearch.mockReturnValue({ page: 1, page_size: 50 })
    vi.mocked(stringsApi.list).mockResolvedValue({ items: rows, total: 2, page: 1, page_size: 50 })
    vi.mocked(stringsApi.pasteReview).mockResolvedValue({
      fingerprint: 'fp-1',
      items: [{ key: 'new_key', mode: 'create', entry: { ...rows[1], id: 'new-1', key: 'new_key', source_text: 'New text' }, issues: {} }],
    })
    vi.mocked(stringsApi.pasteSave).mockResolvedValue({
      action: 'draft', created: 1, updated: 0, changed: 1, published: 0, batch_id: 'paste-batch',
    })
    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Add string' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Add many' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add many' })
    fireEvent.change(within(dialog).getByLabelText('JSON'), { target: { value: '{"new_key": "New text"}' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview' }))
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Save as draft' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    act(() => toastSuccess.mock.calls[0][1].action.onClick())
    const navigation = navigate.mock.calls[0][0]
    expect(navigation.params).toEqual({ projectRef: 'demo-app' })
    const searchResult = typeof navigation.search === 'function'
      ? navigation.search({ page: 1, page_size: 50 })
      : navigation.search
    expect(searchResult).toEqual({ page: 1, page_size: 50, batch_id: 'paste-batch' })
  })
})

describe('catalog pagination recovery', () => {
  it.each([false, true])('only moves after publishing if the page runs out of drafts (another draft: %s)', async (hasAnotherDraft) => {
    const search: StringsSearch = { q: 'auth', status: 'draft', page: 2, page_size: 20, sort: 'key', order: 'asc' }
    useSearch.mockReturnValue(search)
    const draft = rows[1]
    const anotherDraft: StringEntry = { ...rows[0], status: 'draft' }
    const firstPage = Array.from({ length: 20 }, (_, index) => ({
      ...draft, id: `draft-${index}`, key: `auth.draft.${index}`, source_text: `Draft ${index + 1}`,
    }))
    let published = false
    vi.mocked(stringsApi.list).mockImplementation(async (_projectId, params) => {
      const page = params.page ?? 1
      if (params.status !== 'draft') return { items: [], total: 0, page, page_size: 20 }
      const secondPage = hasAnotherDraft ? [anotherDraft] : []
      if (!published) secondPage.push(draft)
      return { items: page === 1 ? firstPage : secondPage, total: firstPage.length + secondPage.length, page, page_size: 20 }
    })
    vi.mocked(stringsApi.editorPreview).mockResolvedValue({ entry: draft, fingerprint: 'review' })
    vi.mocked(stringsApi.editorSave).mockImplementation(async () => {
      published = true
      return { ...draft, status: 'public' }
    })

    const view = renderPage()
    fireEvent.click(await screen.findByText(draft.source_text))
    const dialog = await screen.findByRole('dialog', { name: 'Edit string' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Publish changes' }))
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(screen.queryByText(draft.source_text)).toBeNull())

    if (hasAnotherDraft) {
      expect(screen.getByText('21–21 of 21')).toBeTruthy()
      expect(navigate).not.toHaveBeenCalled()
    } else {
      expect(screen.queryByText('21–20 of 20')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Previous page' })).toBeNull()
      expect(navigate).toHaveBeenCalledWith({ replace: true, search: expect.any(Function) })
      const nextSearch = navigate.mock.lastCall![0].search(search)
      expect(nextSearch).toEqual({ ...search, page: 1 })
      useSearch.mockReturnValue(nextSearch)
      view.rerender(<StringsPage />)
      expect(await screen.findAllByRole('checkbox', { name: 'Select row' })).toHaveLength(20)
      expect(screen.getByText('1–20 of 20')).toBeTruthy()
    }
  })

  it.each([
    { total: 0, lastPage: 1, expectedText: 'No strings left for this batch' },
    { total: 61, lastPage: 4, expectedText: '61–61 of 61' },
  ])('replaces an out-of-range batch URL with page $lastPage for $total results', async ({ total, lastPage, expectedText }) => {
    const search: StringsSearch = { batch_id: 'batch-1', batch_kind: 'translate', page: 5, page_size: 20 }
    useSearch.mockReturnValue(search)
    vi.mocked(stringsApi.list).mockImplementation(async (_projectId, params) => ({
      items: total > 0 && params.page === lastPage ? [rows[0]] : [], total, page: params.page ?? 1, page_size: 20,
    }))

    const view = renderPage()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith({ replace: true, search: expect.any(Function) }))
    expect(screen.queryByText('No strings left for this batch')).toBeNull()
    const nextSearch = navigate.mock.lastCall![0].search(search)
    expect(nextSearch).toEqual({ ...search, page: lastPage })
    useSearch.mockReturnValue(nextSearch)
    view.rerender(<StringsPage />)
    expect(await screen.findByText(expectedText)).toBeTruthy()
    expect(navigate).toHaveBeenCalledTimes(1)
  })

  it('waits for the requested list when placeholder data makes the page look out of range', async () => {
    let resolvePage!: (result: Awaited<ReturnType<typeof stringsApi.list>>) => void
    vi.mocked(stringsApi.list).mockImplementation(async (_projectId, params) => (
      params.page === 2
        ? new Promise((resolve) => { resolvePage = resolve })
        : { items: rows, total: 2, page: 1, page_size: 20 }
    ))

    const view = renderPage()
    expect(await screen.findByText('1–2 of 2')).toBeTruthy()
    useSearch.mockReturnValue({ page: 2 })
    view.rerender(<StringsPage />)
    await waitFor(() => expect(resolvePage).toBeDefined())
    expect(navigate).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Previous page' })).toBeNull()

    await act(async () => resolvePage({ items: [rows[1]], total: 21, page: 2, page_size: 20 }))
    expect(await screen.findByText('21–21 of 21')).toBeTruthy()
    expect(navigate).not.toHaveBeenCalled()
  })
})
