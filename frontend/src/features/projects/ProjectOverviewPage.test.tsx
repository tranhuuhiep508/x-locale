import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activitiesApi } from '@/lib/api/activities'
import { languagesApi, modulesApi, tagsApi } from '@/lib/api/catalog'
import { projectsApi } from '@/lib/api/projects'
import { stringsApi } from '@/lib/api/strings'
import type { Project } from '@/lib/api/types'
import { ProjectOverviewPage } from './ProjectOverviewPage'

vi.mock('@tanstack/react-router', () => ({
  getRouteApi: () => ({ useParams: () => ({ projectRef: 'demo-app' }) }),
  Link: ({
    children,
    to,
    params,
    search,
    ...props
  }: Omit<ComponentProps<'a'>, 'href'> & {
    children: ReactNode
    to: string
    params?: { projectRef: string }
    search?: Record<string, unknown>
  }) => {
    const query = new URLSearchParams(
      Object.entries(search ?? {}).map(([key, value]) => [key, String(value)])
    ).toString()
    return (
      <a
        {...props}
        href={`${to.replace('$projectRef', params?.projectRef ?? '')}${query ? `?${query}` : ''}`}
      >
        {children}
      </a>
    )
  },
}))
vi.mock('@/lib/api/activities', () => ({ activitiesApi: { feed: vi.fn() } }))
vi.mock('@/lib/api/catalog', () => ({
  languagesApi: { list: vi.fn() },
  modulesApi: { list: vi.fn() },
  tagsApi: { list: vi.fn() },
}))
vi.mock('@/lib/api/projects', () => ({ projectsApi: { get: vi.fn(), coverage: vi.fn() } }))
vi.mock('@/lib/api/strings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/strings')>()),
  stringsApi: { list: vi.fn() },
}))

const project: Project = {
  can_change_base_language: false,
  id: 'demo-id',
  slug: 'demo-app',
  name: 'Demo App',
  base_language: 'vi',
  target_languages: ['en', 'ja'],
  layout: 'modular',
  allow_duplicate_keys: false, string_count: 10,
  created_at: null,
  updated_at: null,
  translation_context: null,
}
let client: QueryClient

function renderOverview() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <ProjectOverviewPage />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(projectsApi.get).mockResolvedValue(project)
  vi.mocked(projectsApi.coverage).mockResolvedValue({
    total: 10,
    locales: [
      { locale: 'en', translated: 7, missing: 3 },
      { locale: 'ja', translated: 10, missing: 0 },
    ],
  })
  vi.mocked(languagesApi.list).mockResolvedValue([
    { code: 'vi', name: 'Vietnamese' },
    { code: 'en', name: 'English' },
    { code: 'ja', name: 'Japanese' },
  ])
  vi.mocked(modulesApi.list).mockResolvedValue([])
  vi.mocked(tagsApi.list).mockResolvedValue([])
  vi.mocked(activitiesApi.feed).mockResolvedValue({ items: [], total: 0, page: 1, page_size: 5 })
  vi.mocked(stringsApi.list).mockImplementation(async (_projectRef, params) => ({
    items: [],
    page: 1,
    page_size: 1,
    total: params.state === 'draft,changed,deleting' ? 4 : 10,
  }))
})
afterEach(() => {
  cleanup()
  client?.clear()
})

describe('project overview', () => {
  it.each([
    { targets: ['vi', 'en'], count: 1 },
    { targets: ['vi'], count: 0 },
  ])('excludes legacy base targets from coverage and the language count ($count targets)', async ({ targets, count }) => {
    vi.mocked(projectsApi.get).mockResolvedValue({ ...project, target_languages: targets })
    vi.mocked(projectsApi.coverage).mockResolvedValue({
      total: 10,
      locales: count ? [{ locale: 'en', translated: 10, missing: 0 }] : [],
    })
    renderOverview()
    await screen.findByRole('link', { name: new RegExp(`Languages ${count} Target languages`) })
    expect(screen.getAllByText('Vietnamese')).toHaveLength(1)
    expect(screen.queryByRole('progressbar', { name: 'Vietnamese translation coverage' })).toBeNull()
    expect(document.querySelector('a[href*="missing_locale=vi"]')).toBeNull()
    if (count) {
      await screen.findByRole('progressbar', { name: 'English translation coverage' })
      expect(screen.getByRole('link', { name: /View translations/ }).getAttribute('href')).toBe(
        '/projects/demo-app/strings?complete_locale=en'
      )
    } else {
      expect(screen.getByText('Add a target language')).toBeTruthy()
      expect(screen.queryByRole('progressbar')).toBeNull()
    }
  })

  it('shows working-copy coverage and links to the matching catalog filters', async () => {
    renderOverview()
    await waitFor(() =>
      expect(
        screen
          .getByRole('progressbar', { name: 'English translation coverage' })
          .getAttribute('aria-valuenow')
      ).toBe('70')
    )
    expect(
      screen
        .getByRole('progressbar', { name: 'Japanese translation coverage' })
        .getAttribute('aria-valuenow')
    ).toBe('100')
    expect(screen.getByText('7 of 10 strings translated')).toBeTruthy()
    expect(screen.getByRole('link', { name: /3 missing/ }).getAttribute('href')).toBe(
      '/projects/demo-app/strings?missing_locale=en'
    )
    expect(screen.getByRole('link', { name: /View translations/ }).getAttribute('href')).toBe(
      '/projects/demo-app/strings?complete_locale=ja'
    )
    expect(screen.getByRole('link', { name: /Needs publish 4/ }).getAttribute('href')).toBe(
      '/projects/demo-app/strings?state=draft%2Cchanged%2Cdeleting'
    )
  })

  it('keeps incomplete coverage below 100 percent after rounding', async () => {
    vi.mocked(projectsApi.get).mockResolvedValue({ ...project, string_count: 201, target_languages: ['en'] })
    vi.mocked(projectsApi.coverage).mockResolvedValue({
      total: 201,
      locales: [{ locale: 'en', translated: 200, missing: 1 }],
    })
    renderOverview()
    const progress = await screen.findByRole('progressbar', { name: 'English translation coverage' })
    expect(progress.getAttribute('aria-valuenow')).toBe('99')
    expect(screen.getByRole('link', { name: 'English: 99% translated' })).toBeDefined()
    expect(screen.queryByText('100%')).toBeNull()
  })

  it('shows an empty catalog without claiming completed translations or querying missing counts', async () => {
    vi.mocked(projectsApi.get).mockResolvedValue({ ...project, string_count: 0 })
    vi.mocked(projectsApi.coverage).mockResolvedValue({
      total: 0,
      locales: project.target_languages.map((locale) => ({ locale, translated: 0, missing: 0 })),
    })
    vi.mocked(stringsApi.list).mockResolvedValue({ items: [], total: 0, page: 1, page_size: 1 })
    renderOverview()
    await screen.findByRole('progressbar', { name: 'English translation coverage' })
    expect(screen.getAllByText('No strings yet')).toHaveLength(2)
    expect(
      screen
        .getByRole('progressbar', { name: 'English translation coverage' })
        .getAttribute('aria-valuenow')
    ).toBe('0')
    expect(screen.getAllByRole('link', { name: /View strings/ })).toHaveLength(2)
    expect(vi.mocked(stringsApi.list).mock.calls.some(([, params]) => params.missing_locale)).toBe(
      false
    )
  })

  it('offers a retry for unavailable coverage instead of showing a misleading zero', async () => {
    const coverage = vi.mocked(projectsApi.coverage).getMockImplementation()!
    vi.mocked(projectsApi.coverage).mockRejectedValue(new Error('Offline'))
    renderOverview()
    expect(await screen.findAllByText('Unavailable')).toHaveLength(2)
    expect(screen.queryByRole('progressbar', { name: 'English translation coverage' })).toBeNull()
    vi.mocked(projectsApi.coverage).mockImplementation(coverage)
    fireEvent.click(screen.getByRole('button', { name: 'Retry English coverage' }))
    await waitFor(() =>
      expect(
        screen
          .getByRole('progressbar', { name: 'English translation coverage' })
          .getAttribute('aria-valuenow')
      ).toBe('70')
    )
  })

  it('requests coverage once for thirty target languages without per-language catalog requests', async () => {
    const locales = Array.from({ length: 30 }, (_, index) => `locale-${index}`)
    vi.mocked(projectsApi.get).mockResolvedValue({ ...project, target_languages: locales })
    vi.mocked(projectsApi.coverage).mockResolvedValue({
      total: 10,
      locales: locales.map((locale) => ({ locale, translated: 0, missing: 10 })),
    })
    renderOverview()
    await waitFor(() => expect(screen.getAllByRole('progressbar')).toHaveLength(30))
    expect(projectsApi.coverage).toHaveBeenCalledTimes(1)
    expect(projectsApi.coverage).toHaveBeenCalledWith('demo-app')
    expect(stringsApi.list).toHaveBeenCalledTimes(1)
    expect(vi.mocked(stringsApi.list).mock.calls[0][1]).toMatchObject({
      state: 'draft,changed,deleting',
    })
    expect(vi.mocked(stringsApi.list).mock.calls[0][1].missing_locale).toBeUndefined()
  })

  it('guides projects without target languages to settings', async () => {
    vi.mocked(projectsApi.get).mockResolvedValue({ ...project, target_languages: [] })
    renderOverview()
    await screen.findByText('Add a target language')
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.getByRole('link', { name: /Manage languages/ }).getAttribute('href')).toBe(
      '/projects/demo-app/settings'
    )
  })

  it('keeps activity errors distinct from an empty activity feed', async () => {
    vi.mocked(activitiesApi.feed).mockRejectedValue(new Error('Offline'))
    renderOverview()
    await screen.findByText('Couldn’t load activity')
    expect(screen.queryByText('No activity yet')).toBeNull()
  })

  it('surfaces project readiness, module slugs, and tag pills in the blueprint', async () => {
    vi.mocked(modulesApi.list).mockResolvedValue([
      {
        id: 'm1',
        slug: 'auth',
        name: 'Auth',
        description: null,
        translation_context: null,
        position: 0,
        string_count: 4,
      },
      {
        id: 'm2',
        slug: 'billing',
        name: 'Billing',
        description: null,
        translation_context: null,
        position: 1,
        string_count: 6,
      },
    ])
    vi.mocked(tagsApi.list).mockResolvedValue([
      { id: 't1', name: 'Release 2.0', color: '#2563eb', string_count: 5 },
    ])
    renderOverview()

    await screen.findByRole('heading', { name: 'Demo App' })
    await screen.findByText('85%')
    expect(
      (await screen.findByRole('link', { name: 'Review publish queue (4)' })).getAttribute('href')
    ).toBe('/projects/demo-app/strings?state=draft%2Cchanged%2Cdeleting')
    expect(await screen.findByText('auth')).toBeTruthy()
    expect(screen.getByText('billing')).toBeTruthy()
    expect(screen.getByText('Release 2.0')).toBeTruthy()
  })

  it('filters target languages by completion when more than four targets exist', async () => {
    const locales = ['en', 'ja', 'fr', 'de', 'es']
    vi.mocked(projectsApi.get).mockResolvedValue({ ...project, target_languages: locales })
    vi.mocked(projectsApi.coverage).mockResolvedValue({
      total: 10,
      locales: [
        { locale: 'en', translated: 10, missing: 0 },
        { locale: 'ja', translated: 10, missing: 0 },
        { locale: 'fr', translated: 6, missing: 4 },
        { locale: 'de', translated: 0, missing: 10 },
        { locale: 'es', translated: 10, missing: 0 },
      ],
    })
    renderOverview()

    await waitFor(() => expect(screen.getAllByRole('progressbar')).toHaveLength(5))

    fireEvent.click(screen.getByRole('radio', { name: /Needs work \(2\)/ }))
    await waitFor(() => expect(screen.getAllByRole('progressbar')).toHaveLength(2))
    expect(screen.getByRole('progressbar', { name: 'fr translation coverage' })).toBeTruthy()
    expect(screen.getByRole('progressbar', { name: 'de translation coverage' })).toBeTruthy()

    fireEvent.click(screen.getByRole('radio', { name: /Complete \(3\)/ }))
    await waitFor(() => expect(screen.getAllByRole('progressbar')).toHaveLength(3))
  })
})
