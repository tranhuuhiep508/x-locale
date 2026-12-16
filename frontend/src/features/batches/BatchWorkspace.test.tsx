import { useBlocker, useNavigate } from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Profiler } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { BatchWorkspace } from './BatchWorkspace'
import { stringsApi } from '@/lib/api/strings'
import { jobsApi } from '@/lib/api/jobs'
import { ApiError } from '@/lib/api/client'
import { toast } from 'sonner'
import { projectQuery } from '@/lib/queries'
import { formatRelativeTime } from '@/lib/utils'
import type { CliPushBatch, Project, StringEntry, TranslateProposalItem } from '@/lib/api/types'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="#">{children}</a>,
  useBlocker: vi.fn(),
  useNavigate: vi.fn(),
}))
vi.mock('@/lib/api/strings', () => ({
  stringsApi: {
    cliPushBatch: vi.fn(),
    publishCliPushBatch: vi.fn(),
    saveCliPushBatch: vi.fn(),
    update: vi.fn(),
    translateProposals: vi.fn(),
    translateApply: vi.fn(),
    batch: vi.fn(),
  },
}))
vi.mock('@/lib/api/jobs', async (original) => ({
  ...(await original<typeof import('@/lib/api/jobs')>()),
  jobsApi: { get: vi.fn() },
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/features/strings/use-qa-watch', () => ({ useQaWatch: () => ({}) }))

const project: Project = {
  id: 'p',
  slug: 'demo',
  name: 'Demo',
  base_language: 'vi',
  target_languages: ['en', 'ja'],
  layout: 'flat',
  allow_duplicate_keys: false,
  string_count: 1,
  created_at: null,
  updated_at: null,
  can_change_base_language: false,
  translation_context: null,
}
const entry = (i = 0): StringEntry => ({
  id: `s${i}`,
  key: `login.${i}`,
  source_text: 'Nguồn mới',
  description: null,
  status: 'public',
  state: 'changed',
  pending_delete: false,
  deleted_at: null,
  has_unpublished_changes: true,
  published_at: null,
  published_key: `login.${i}`,
  published_source_text: 'Nguồn cũ',
  published_module_id: null,
  published_module_slug: null,
  module_id: null,
  module_slug: null,
  tags: [],
  created_at: null,
  created_by_type: null,
  created_by_label: null,
  updated_at: null,
  updated_by_type: null,
  updated_by_label: null,
  translations: [
    {
      id: null,
      updated_at: null,
      locale: 'en',
      value: 'Old',
      published_value: 'Old',
      confidence: null,
    },
    {
      id: null,
      updated_at: null,
      locale: 'ja',
      value: '既存',
      published_value: '既存',
      confidence: null,
    },
  ],
})
const proposal = (i = 0): TranslateProposalItem => ({
  string_id: `s${i}`,
  key: `login.${i}`,
  source_text: 'Nguồn mới',
  status: 'public',
  translations: { en: 'Generated', ja: '生成済み' },
  scores: { en: 90 },
})
const navigate = vi.fn()
let batch: CliPushBatch
let qc: QueryClient
function show(onRender?: () => void) {
  qc.setQueryData(projectQuery('demo').queryKey, project)
  const workspace = <BatchWorkspace projectRef="demo" batchId="push" />
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        {onRender ? (
          <Profiler id="batch-workspace" onRender={onRender}>
            {workspace}
          </Profiler>
        ) : (
          workspace
        )}
      </TooltipProvider>
    </QueryClientProvider>
  )
}
async function loaded() {
  await screen.findByText('1 strings in this batch')
}
beforeEach(() => {
  vi.resetAllMocks()
  navigate.mockReset().mockResolvedValue(undefined)
  vi.mocked(useNavigate).mockReturnValue(navigate)
  vi.mocked(useBlocker).mockReturnValue({ status: 'idle' } as ReturnType<typeof useBlocker>)
  sessionStorage.clear()
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  batch = {
    items: [entry()],
    fingerprint: 'reviewed',
    batch_id: 'push',
    actor_label: 'Dev User',
    created_at: null,
    created_count: 0,
    updated_count: 1,
    excluded_count: 0,
  }
  vi.mocked(stringsApi.cliPushBatch).mockImplementation(async () => structuredClone(batch))
  vi.mocked(stringsApi.translateProposals).mockResolvedValue({
    items: [proposal()],
    locales: ['en'],
    job_id: null,
    total: 1,
    page: 1,
    page_size: 50,
  })
  vi.mocked(stringsApi.saveCliPushBatch).mockResolvedValue({ affected: 1, batch_id: 'draft-save' })
  vi.mocked(stringsApi.publishCliPushBatch).mockResolvedValue({
    affected: 1,
    batch_id: 'publication',
  })
})
afterEach(() => {
  cleanup()
  qc.clear()
})

it('shows who pushed the batch and when', async () => {
  batch.created_at = '2026-01-01T00:00:00Z'
  show()
  await loaded()
  expect(screen.getByText(`Dev User · ${formatRelativeTime(batch.created_at)}`)).toBeDefined()
})

it('keeps generated translations temporary and never calls intermediate write APIs', async () => {
  show()
  await loaded()
  fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
  await screen.findByText(/Translations are ready for review/)
  expect(
    (screen.getByRole('textbox', { name: 'EN translation for login.0' }) as HTMLTextAreaElement)
      .value
  ).toBe('Generated')
  expect(stringsApi.update).not.toHaveBeenCalled()
  expect(stringsApi.translateApply).not.toHaveBeenCalled()
  expect(stringsApi.publishCliPushBatch).not.toHaveBeenCalled()
  expect(batch.items[0].translations[0].value).toBe('Old')
})
it('keeps blur edits local and sends one atomic publication request', async () => {
  show()
  await loaded()
  const field = screen.getByRole('textbox', { name: 'EN translation for login.0' })
  fireEvent.change(field, { target: { value: 'Human edit' } })
  fireEvent.blur(field)
  expect(stringsApi.update).not.toHaveBeenCalled()
  expect(stringsApi.translateApply).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: /Publish batch/ }))
  await waitFor(() =>
    expect(stringsApi.publishCliPushBatch).toHaveBeenCalledWith('demo', 'push', {
      fingerprint: 'reviewed',
      items: [
        {
          string_id: 's0',
          expected_source_text: 'Nguồn mới',
          translations: { en: 'Human edit' },
          scores: { en: null },
        },
      ],
    })
  )
})

it('saves a correction that restores the published translation', async () => {
  batch.items[0].published_source_text = batch.items[0].source_text
  batch.items[0].translations[0].value = 'Unwanted saved edit'
  vi.mocked(stringsApi.publishCliPushBatch).mockResolvedValue({
    affected: 0,
    batch_id: 'correction',
  })
  show()
  await loaded()
  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.0' }), {
    target: { value: 'Old' },
  })
  const publish = screen.getByRole('button', { name: 'Publish batch' }) as HTMLButtonElement
  expect(publish.disabled).toBe(false)
  fireEvent.click(publish)
  await waitFor(() =>
    expect(stringsApi.publishCliPushBatch).toHaveBeenCalledWith('demo', 'push', {
      fingerprint: 'reviewed',
      items: [
        {
          string_id: 's0',
          expected_source_text: 'Nguồn mới',
          translations: { en: 'Old' },
          scores: { en: null },
        },
      ],
    })
  )
  const confirmation = await screen.findByText('Batch saved as draft')
  expect(confirmation.closest('[role="status"]')?.textContent).toContain(
    'Saved to the working copy. Public translations are unchanged.'
  )
  expect(toast.success).toHaveBeenCalledWith(
    'Batch saved as draft. Public translations are unchanged.',
    expect.objectContaining({ action: expect.objectContaining({ label: 'View changes' }) }),
  )
})

it('keeps publication disabled when an empty translation only gains whitespace', async () => {
  const row = batch.items[0]
  row.state = 'published'
  row.published_source_text = row.source_text
  row.has_unpublished_changes = false
  row.translations[0].value = ''
  row.translations[0].published_value = null
  show()
  await loaded()
  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.0' }), {
    target: { value: '   ' },
  })
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Publish batch' }).disabled).toBe(true)
})

it('saves an explicit clear of stored whitespace in a batch draft', async () => {
  const row = batch.items[0]
  row.state = 'published'
  row.published_source_text = row.source_text
  row.has_unpublished_changes = false
  row.translations[0].value = '\n'
  row.translations[0].published_value = null
  show()
  await loaded()
  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.0' }), {
    target: { value: '' },
  })
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save as draft' })
  expect(save.disabled).toBe(false)
  fireEvent.click(save)
  await waitFor(() => expect(stringsApi.saveCliPushBatch).toHaveBeenCalledWith('demo', 'push', {
    fingerprint: 'reviewed',
    items: [{
      string_id: row.id, expected_source_text: row.source_text,
      translations: { en: '' }, scores: { en: null },
    }],
  }))
})

it('keeps completion disabled when temporary edits match the saved working copy', async () => {
  batch.items[0].published_source_text = batch.items[0].source_text
  batch.items[0].state = 'published'
  batch.items[0].has_unpublished_changes = false
  show()
  await loaded()
  const publish = screen.getByRole('button', { name: 'Publish batch' }) as HTMLButtonElement
  expect(publish.disabled).toBe(true)
  const english = screen.getByRole('textbox', { name: 'EN translation for login.0' })
  fireEvent.change(english, { target: { value: 'Temporary edit' } })
  expect(publish.disabled).toBe(false)
  fireEvent.change(english, { target: { value: 'Old' } })
  expect(publish.disabled).toBe(true)
  expect(stringsApi.publishCliPushBatch).not.toHaveBeenCalled()
})
it('discards temporary translations when the workflow is left and reopened', async () => {
  const view = show()
  await loaded()
  fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
  await screen.findByText(/Translations are ready for review/)
  view.unmount()
  show()
  await loaded()
  expect(
    (screen.getByRole('textbox', { name: 'EN translation for login.0' }) as HTMLTextAreaElement)
      .value
  ).toBe('Old')
  expect(jobsApi.get).not.toHaveBeenCalled()
  expect(stringsApi.translateApply).not.toHaveBeenCalled()
  expect(stringsApi.publishCliPushBatch).not.toHaveBeenCalled()
})
it('does not resume previously stored jobs after reloading', async () => {
  sessionStorage.setItem('x-locale-batch-job:demo:push', 'abandoned-job')
  show()
  await loaded()
  expect(jobsApi.get).not.toHaveBeenCalled()
  expect(
    (screen.getByRole('textbox', { name: 'EN translation for login.0' }) as HTMLTextAreaElement)
      .value
  ).toBe('Old')
})
it('retains all temporary edits after a failed final transaction and can retry it', async () => {
  vi.mocked(stringsApi.publishCliPushBatch)
    .mockRejectedValueOnce(new Error('Publication failed'))
    .mockResolvedValue({ affected: 1, batch_id: 'b' })
  show()
  await loaded()
  fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
  await screen.findByText(/Translations are ready for review/)
  fireEvent.click(screen.getByRole('button', { name: /Publish batch/ }))
  await screen.findByText('Publication failed')
  expect(
    (screen.getByRole('textbox', { name: 'EN translation for login.0' }) as HTMLTextAreaElement)
      .value
  ).toBe('Generated')
  fireEvent.click(screen.getByRole('button', { name: /Publish batch/ }))
  await waitFor(() => expect(stringsApi.publishCliPushBatch).toHaveBeenCalledTimes(2))
  expect(stringsApi.translateApply).not.toHaveBeenCalled()
})
it('requires restarting after a stale final snapshot and discards old temporary values', async () => {
  vi.mocked(stringsApi.publishCliPushBatch).mockRejectedValueOnce(
    new ApiError(409, 'Changed', { detail: { code: 'publish_fingerprint_mismatch' } })
  )
  show()
  await loaded()
  fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
  await screen.findByText(/Translations are ready for review/)
  fireEvent.click(screen.getByRole('button', { name: /Publish batch/ }))
  await screen.findByText(/The batch changed. Nothing was saved/)
  expect(
    (screen.getByRole('button', { name: /Publish batch/ }) as HTMLButtonElement).disabled
  ).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Restart workflow' }))
  await screen.findByRole('alertdialog', { name: 'Restart this workflow?' })
  fireEvent.click(screen.getByRole('button', { name: 'Discard and restart' }))
  await waitFor(() =>
    expect(
      (screen.getByRole('textbox', { name: 'EN translation for login.0' }) as HTMLTextAreaElement)
        .value
    ).toBe('Old')
  )
  expect(stringsApi.publishCliPushBatch).toHaveBeenCalledTimes(1)
})
it('publishes over 100 staged strings in a single final request across pages', async () => {
  batch.items = Array.from({ length: 101 }, (_, i) => entry(i))
  vi.mocked(stringsApi.translateProposals).mockResolvedValue({
    items: Array.from({ length: 101 }, (_, i) => proposal(i)),
    locales: ['en'],
    job_id: null,
    total: 101,
    page: 1,
    page_size: 101,
  })
  show()
  await screen.findByText('101 strings in this batch')
  fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
  await screen.findByText(/Translations are ready for review/)
  expect(stringsApi.translateProposals).toHaveBeenCalledWith(
    'demo',
    expect.objectContaining({ exclude_cells: {} })
  )
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  expect(
    (screen.getByRole('textbox', { name: 'EN translation for login.50' }) as HTMLTextAreaElement)
      .value
  ).toBe('Generated')
  fireEvent.click(screen.getByRole('button', { name: /Publish batch/ }))
  await waitFor(() => expect(stringsApi.publishCliPushBatch).toHaveBeenCalledTimes(1))
  expect(vi.mocked(stringsApi.publishCliPushBatch).mock.calls[0][2].items.length).toBe(101)
  expect(stringsApi.translateApply).not.toHaveBeenCalled()
})
it('stages successful async results in memory only', async () => {
  vi.mocked(stringsApi.translateProposals).mockResolvedValue({
    items: [],
    job_id: 'job',
    locales: ['en'],
    total: 1,
    page: 1,
    page_size: 1,
  })
  vi.mocked(jobsApi.get).mockResolvedValue({
    id: 'job',
    kind: 'translate_proposals',
    status: 'completed',
    result: { items: [proposal()] },
    error: null,
    created_at: null,
    completed_at: null,
    progress: null,
  })
  show()
  await loaded()
  fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
  await screen.findByText(/Translations are ready for review/)
  expect(stringsApi.translateApply).not.toHaveBeenCalled()
  expect(stringsApi.publishCliPushBatch).not.toHaveBeenCalled()
  expect(sessionStorage.getItem('x-locale-batch-job:demo:push')).toBeNull()
})
it('does not stage a late response after leaving the workflow', async () => {
  let resolve!: (value: Awaited<ReturnType<typeof stringsApi.translateProposals>>) => void
  vi.mocked(stringsApi.translateProposals).mockReturnValue(
    new Promise((done) => {
      resolve = done
    })
  )
  const view = show()
  await loaded()
  fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
  view.unmount()
  resolve({ items: [proposal()], job_id: null, locales: ['en'], total: 1, page: 1, page_size: 1 })
  show()
  await loaded()
  expect(
    (screen.getByRole('textbox', { name: 'EN translation for login.0' }) as HTMLTextAreaElement)
      .value
  ).toBe('Old')
  expect(stringsApi.translateApply).not.toHaveBeenCalled()
})

it('uses every project target language automatically and marks the current review step', async () => {
  show()
  await loaded()
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(
    screen.getByText('Translate', { exact: false, selector: 'li[aria-current="step"] span' })
  ).toBeDefined()
  fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
  await screen.findByText(/Translations are ready for review/)
  expect(stringsApi.translateProposals).toHaveBeenCalledWith(
    'demo',
    expect.objectContaining({ locales: ['en', 'ja'], batch_id: 'push' })
  )
  expect(
    screen.getByText('Review', { exact: true }).closest('li')?.getAttribute('aria-current')
  ).toBe('step')
})
it('keeps temporary edits when restart is cancelled and discards them only after confirmation', async () => {
  const confirm = vi.spyOn(window, 'confirm')
  show()
  await loaded()
  const field = screen.getByRole('textbox', { name: 'EN translation for login.0' })
  fireEvent.change(field, { target: { value: 'My review' } })
  fireEvent.click(screen.getByRole('button', { name: 'Restart workflow' }))
  await screen.findByRole('alertdialog', { name: 'Restart this workflow?' })
  fireEvent.click(screen.getByRole('button', { name: 'Keep reviewing' }))
  expect((field as HTMLTextAreaElement).value).toBe('My review')
  fireEvent.click(screen.getByRole('button', { name: 'Restart workflow' }))
  fireEvent.click(screen.getByRole('button', { name: 'Discard and restart' }))
  await waitFor(() => expect((field as HTMLTextAreaElement).value).toBe('Old'))
  expect(confirm).not.toHaveBeenCalled()
})
it('uses the shadcn leave dialog to cancel or continue blocked navigation', async () => {
  const reset = vi.fn()
  const proceed = vi.fn()
  vi.mocked(useBlocker).mockReturnValue({
    status: 'blocked',
    reset,
    proceed,
  } as unknown as ReturnType<typeof useBlocker>)
  show()
  await screen.findByRole('alertdialog', { name: 'Leave this workflow?' })
  fireEvent.click(screen.getByRole('button', { name: 'Keep reviewing' }))
  expect(reset).toHaveBeenCalledTimes(1)
  expect(proceed).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Discard and leave' }))
  expect(proceed).toHaveBeenCalledTimes(1)
})
it('shows pending translations outside project targets for publication review', async () => {
  batch.items[0].translations.push({
    id: null,
    updated_at: null,
    locale: 'fr',
    value: 'En attente',
    published_value: 'Ancien',
    confidence: null,
  })
  show()
  await loaded()
  expect(
    (screen.getByRole('textbox', { name: 'FR translation for login.0' }) as HTMLTextAreaElement)
      .value
  ).toBe('En attente')
  expect(screen.getByText('Ancien')).toBeDefined()
})

it('distinguishes published values from changes to publish', async () => {
  show()
  await loaded()
  expect(screen.getByLabelText('Published source')).toBeDefined()
  expect(screen.getByText('Nguồn cũ')).toBeDefined()
  expect(screen.getByText('Source to publish:')).toBeDefined()
  expect(screen.getAllByText('No change from published')).toHaveLength(2)
  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.0' }), {
    target: { value: 'New text' },
  })
  expect(screen.getAllByText('Changed from published')).toHaveLength(1)
  expect(screen.getByText('Old')).toBeDefined()
})

it('retries only unresolved AI cells without replacing human edits', async () => {
  vi.mocked(stringsApi.translateProposals)
    .mockResolvedValueOnce({
      items: [{ ...proposal(), translations: { en: 'Generated' } }],
      locales: ['en', 'ja'],
      job_id: null,
      total: 1,
      page: 1,
      page_size: 50,
    })
    .mockResolvedValueOnce({
      items: [{ ...proposal(), translations: { en: 'Must not replace', ja: 'Recovered' } }],
      locales: ['en', 'ja'],
      job_id: null,
      total: 1,
      page: 1,
      page_size: 50,
    })
  show()
  await loaded()
  fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
  await screen.findByText(/1 translations still need review/)
  expect(
    (screen.getByRole('button', { name: 'Publish batch' }) as HTMLButtonElement).disabled
  ).toBe(true)
  const english = screen.getByRole('textbox', {
    name: 'EN translation for login.0',
  }) as HTMLTextAreaElement
  fireEvent.change(english, { target: { value: 'Human review' } })
  fireEvent.click(screen.getByRole('button', { name: 'Retry unresolved' }))
  await screen.findByText(/Translations are ready for review/)
  expect(stringsApi.translateProposals).toHaveBeenLastCalledWith(
    'demo',
    expect.objectContaining({ exclude_cells: { s0: ['en'] } })
  )
  expect(english.value).toBe('Human review')
  expect(
    (screen.getByRole('textbox', { name: 'JA translation for login.0' }) as HTMLTextAreaElement)
      .value
  ).toBe('Recovered')
  expect(
    (screen.getByRole('button', { name: 'Publish batch' }) as HTMLButtonElement).disabled
  ).toBe(false)
})

it('allows manual edits to satisfy remaining unresolved cells', async () => {
  vi.mocked(stringsApi.translateProposals).mockResolvedValueOnce({
    items: [{ ...proposal(), translations: { en: 'Generated', ja: '' } }],
    locales: ['en', 'ja'],
    job_id: null,
    total: 1,
    page: 1,
    page_size: 50,
  })
  show()
  await loaded()
  fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
  await screen.findByText(/1 translations still need review/)
  expect(
    (screen.getByRole('button', { name: 'Publish batch' }) as HTMLButtonElement).disabled
  ).toBe(true)
  const japanese = screen.getByRole('textbox', {
    name: 'JA translation for login.0',
  }) as HTMLTextAreaElement
  fireEvent.change(japanese, { target: { value: 'Manual JA' } })
  expect(
    (screen.getByRole('button', { name: 'Publish batch' }) as HTMLButtonElement).disabled
  ).toBe(false)
})

it('generates remaining locales after an initial manual edit', async () => {
  show()
  await loaded()
  const english = screen.getByRole('textbox', {
    name: 'EN translation for login.0',
  }) as HTMLTextAreaElement
  fireEvent.change(english, { target: { value: 'Manual English' } })
  const translate = screen.getByRole('button', { name: 'Translate all' }) as HTMLButtonElement
  expect(translate.disabled).toBe(false)
  fireEvent.click(translate)
  await screen.findByText(/Translations are ready for review/)
  expect(stringsApi.translateProposals).toHaveBeenCalledWith(
    'demo',
    expect.objectContaining({ exclude_cells: { s0: ['en'] } })
  )
  expect(english.value).toBe('Manual English')
  expect(
    (screen.getByRole('textbox', { name: 'JA translation for login.0' }) as HTMLTextAreaElement)
      .value
  ).toBe('生成済み')
})

it('blocks edits and publication until restart loads the latest snapshot', async () => {
  show()
  await loaded()
  const english = screen.getByRole('textbox', {
    name: 'EN translation for login.0',
  }) as HTMLTextAreaElement
  fireEvent.change(english, { target: { value: 'Discard this' } })
  let resolve!: (value: CliPushBatch) => void
  vi.mocked(stringsApi.cliPushBatch).mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  fireEvent.click(screen.getByRole('button', { name: 'Restart workflow' }))
  fireEvent.click(screen.getByRole('button', { name: 'Discard and restart' }))
  expect(english.disabled).toBe(true)
  expect(
    (screen.getByRole('button', { name: /Translate all/ }) as HTMLButtonElement).disabled
  ).toBe(true)
  const publish = screen.getByRole('button', { name: 'Publish batch' }) as HTMLButtonElement
  expect(publish.disabled).toBe(true)
  fireEvent.change(english, { target: { value: 'Edit from old snapshot' } })
  const next = structuredClone(batch)
  next.fingerprint = 'concurrent-review'
  next.items[0].translations[0].value = 'Concurrent saved translation'
  resolve(next)
  await waitFor(() => expect(english.disabled).toBe(false))
  expect(english.value).toBe('Concurrent saved translation')
  fireEvent.click(publish)
  await waitFor(() =>
    expect(stringsApi.publishCliPushBatch).toHaveBeenCalledWith('demo', 'push', {
      fingerprint: 'concurrent-review',
      items: [],
    })
  )
})

it('requires a successful restart after the snapshot reload fails', async () => {
  show()
  await loaded()
  const english = screen.getByRole('textbox', {
    name: 'EN translation for login.0',
  }) as HTMLTextAreaElement
  fireEvent.change(english, { target: { value: 'Discard this' } })
  vi.mocked(stringsApi.cliPushBatch).mockRejectedValueOnce(new Error('Reload failed'))
  fireEvent.click(screen.getByRole('button', { name: 'Restart workflow' }))
  fireEvent.click(screen.getByRole('button', { name: 'Discard and restart' }))
  await screen.findByText('Reload failed')
  expect(english.disabled).toBe(true)
  expect(
    (screen.getByRole('button', { name: 'Publish batch' }) as HTMLButtonElement).disabled
  ).toBe(true)
  expect(
    (screen.getByRole('button', { name: 'Translate all' }) as HTMLButtonElement).disabled
  ).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Restart workflow' }))
  fireEvent.click(screen.getByRole('button', { name: 'Discard and restart' }))
  await waitFor(() => expect(english.disabled).toBe(false))
  expect(english.value).toBe('Old')
  expect(stringsApi.publishCliPushBatch).not.toHaveBeenCalled()
})

it('keeps historical locales read-only and excludes them from publication edits', async () => {
  batch.items[0].translations.push({
    id: null,
    updated_at: null,
    locale: 'fr',
    value: 'Historic',
    published_value: 'Avant',
    confidence: null,
  })
  show()
  await loaded()
  expect(
    (screen.getByRole('textbox', { name: 'FR translation for login.0' }) as HTMLTextAreaElement)
      .readOnly
  ).toBe(true)
  fireEvent.change(screen.getByRole('textbox', { name: 'FR translation for login.0' }), {
    target: { value: 'Rejected' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Publish batch' }))
  await waitFor(() =>
    expect(stringsApi.publishCliPushBatch).toHaveBeenCalledWith('demo', 'push', {
      fingerprint: 'reviewed',
      items: [],
    })
  )
})
it('announces publication success, stays in the workspace, and offers a Strings link', async () => {
  show()
  await loaded()
  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.0' }), {
    target: { value: 'Reviewed English' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Publish batch' }))
  const confirmation = await screen.findByText('Batch published')
  expect(confirmation.closest('[role="status"]')?.textContent).toContain(
    'Available on the next public pull or export.'
  )
  expect(toast.success).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(stringsApi.cliPushBatch).toHaveBeenCalledTimes(2))
  expect(navigate).not.toHaveBeenCalled()
  expect(screen.getByRole('heading', { name: 'CLI push batch' })).toBeDefined()
  expect(screen.getByRole('link', { name: 'View in Strings' })).toBeDefined()
})

it('keeps failed publication in the workspace without announcing success or navigating', async () => {
  vi.mocked(stringsApi.publishCliPushBatch).mockRejectedValueOnce(new Error('Publication failed'))
  show()
  await loaded()
  fireEvent.click(screen.getByRole('button', { name: 'Publish batch' }))
  await screen.findByText('Publication failed')
  expect(toast.success).not.toHaveBeenCalled()
  expect(navigate).not.toHaveBeenCalled()
})

it('preserves success when refresh fails and reloads without saving again', async () => {
  vi.mocked(stringsApi.cliPushBatch)
    .mockResolvedValueOnce(structuredClone(batch))
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValue(structuredClone(batch))
  show()
  await loaded()
  fireEvent.click(screen.getByRole('button', { name: 'Publish batch' }))
  const reload = await screen.findByRole('button', { name: 'Reload batch' })
  expect(screen.getByText('Batch published')).toBeDefined()
  expect(screen.queryByText('Workflow could not complete')).toBeNull()
  expect(
    (screen.getByRole('button', { name: 'Publish batch' }) as HTMLButtonElement).disabled
  ).toBe(true)
  fireEvent.click(reload)
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Reload batch' })).toBeNull())
  expect(stringsApi.publishCliPushBatch).toHaveBeenCalledTimes(1)
})

it('does not redirect a user who already left while publication was pending', async () => {
  let resolve!: (value: Awaited<ReturnType<typeof stringsApi.publishCliPushBatch>>) => void
  vi.mocked(stringsApi.publishCliPushBatch).mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  const view = show()
  await loaded()
  fireEvent.click(screen.getByRole('button', { name: 'Publish batch' }))
  view.unmount()
  await act(async () => {
    resolve({ affected: 1, batch_id: 'publication' })
  })
  expect(toast.success).toHaveBeenCalledTimes(1)
  expect(navigate).not.toHaveBeenCalled()
})

it('saves edits as draft without publication and uses the refreshed fingerprint for later publish', async () => {
  const saved = structuredClone(batch)
  saved.fingerprint = 'saved-draft'
  saved.items[0].translations[0].value = 'Working English'
  vi.mocked(stringsApi.cliPushBatch)
    .mockResolvedValueOnce(structuredClone(batch))
    .mockResolvedValue(saved)
  show()
  await loaded()
  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.0' }), {
    target: { value: 'Working English' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Save as draft' }))
  const confirmation = await screen.findByText('Batch saved as draft')
  expect(confirmation.closest('[role="status"]')?.textContent).toContain(
    'Saved to the working copy. Public translations are unchanged.'
  )
  expect(toast.success).toHaveBeenCalledTimes(1)
  expect(toast.success).toHaveBeenCalledWith('Batch saved as draft. Public translations are unchanged.', {
    duration: 8000, position: 'top-right', action: { label: 'View changes', onClick: expect.any(Function) },
  })
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: 'Save as draft' }) as HTMLButtonElement).disabled
    ).toBe(true)
  )
  expect(stringsApi.saveCliPushBatch).toHaveBeenCalledWith('demo', 'push', {
    fingerprint: 'reviewed',
    items: [
      {
        string_id: 's0',
        expected_source_text: 'Nguồn mới',
        translations: { en: 'Working English' },
        scores: { en: null },
      },
    ],
  })
  expect(stringsApi.publishCliPushBatch).not.toHaveBeenCalled()
  expect(navigate).not.toHaveBeenCalled()
  expect(screen.getByText('Old')).toBeDefined()
  fireEvent.click(screen.getByRole('button', { name: 'Publish batch' }))
  await waitFor(() =>
    expect(stringsApi.publishCliPushBatch).toHaveBeenCalledWith('demo', 'push', {
      fingerprint: 'saved-draft',
      items: [],
    })
  )
})

it('keeps local edits when saving as draft fails', async () => {
  vi.mocked(stringsApi.saveCliPushBatch).mockRejectedValueOnce(new Error('Draft save failed'))
  show()
  await loaded()
  const field = screen.getByRole('textbox', {
    name: 'EN translation for login.0',
  }) as HTMLTextAreaElement
  fireEvent.change(field, { target: { value: 'Keep my edit' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save as draft' }))
  await screen.findByText('Draft save failed')
  expect(field.value).toBe('Keep my edit')
  expect(toast.success).not.toHaveBeenCalled()
  expect(stringsApi.publishCliPushBatch).not.toHaveBeenCalled()
})

it('allows partial generation to be saved as draft while publication still requires review', async () => {
  vi.mocked(stringsApi.translateProposals).mockResolvedValueOnce({
    items: [{ ...proposal(), translations: { en: 'Generated' } }],
    locales: ['en', 'ja'],
    job_id: null,
    total: 1,
    page: 1,
    page_size: 50,
  })
  show()
  await loaded()
  fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
  await screen.findByText(/1 translations still need review/)
  expect(
    (screen.getByRole('button', { name: 'Publish batch' }) as HTMLButtonElement).disabled
  ).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Save as draft' }))
  await waitFor(() =>
    expect(stringsApi.saveCliPushBatch).toHaveBeenCalledWith('demo', 'push', {
      fingerprint: 'reviewed',
      items: [
        {
          string_id: 's0',
          expected_source_text: 'Nguồn mới',
          translations: { en: 'Generated' },
          scores: { en: 90 },
        },
      ],
    })
  )
  expect(stringsApi.publishCliPushBatch).not.toHaveBeenCalled()
})

it.each([false, true])('offers this save batch in the toast without leaving the workspace (publish: %s)', async (publish) => {
  show()
  await loaded()
  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.0' }), {
    target: { value: 'Working English' },
  })
  fireEvent.click(screen.getByRole('button', { name: publish ? 'Publish batch' : 'Save as draft' }))
  await screen.findByText(publish ? 'Batch published' : 'Batch saved as draft')
  expect(toast.success).toHaveBeenCalledTimes(1)
  expect(navigate).not.toHaveBeenCalled()
  const options = vi.mocked(toast.success).mock.calls[0][1]!
  expect(options.duration).toBe(8000)
  const action = options.action as { label: string; onClick: () => void }
  expect(action.label).toBe('View changes')
  act(() => action.onClick())
  expect(navigate).toHaveBeenCalledWith({
    to: '/projects/$projectRef/strings', params: { projectRef: 'demo' },
    search: { page: 1, batch_id: publish ? 'publication' : 'draft-save' },
  })
})

it('handles server-paginated batches and publishes edits from multiple pages in one request', async () => {
  const page1Entries = Array.from({ length: 50 }, (_, i) => entry(i))
  const page2Entries = Array.from({ length: 50 }, (_, i) => entry(50 + i))
  const makePage = (items: StringEntry[], page: number): CliPushBatch => ({
    items,
    fingerprint: 'full-batch-fp',
    total: 120,
    page,
    page_size: 50,
    counts: { new: 0, update: 120, removal: 0, noop: 0 },
    missing_count: 0,
    review_locales: ['en', 'ja'],
    batch_id: 'push',
    actor_label: 'Dev User',
    created_at: null,
    created_count: 0,
    updated_count: 120,
    excluded_count: 0,
  })

  vi.mocked(stringsApi.cliPushBatch).mockImplementation(async (_proj, _id, params) => {
    const p = params?.page ?? 1
    return structuredClone(makePage(p === 2 ? page2Entries : page1Entries, p))
  })

  show()
  await screen.findByText('120 strings in this batch')

  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.0' }), {
    target: { value: 'Edited page 1' },
  })

  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByRole('textbox', { name: 'EN translation for login.50' })

  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.50' }), {
    target: { value: 'Edited page 2' },
  })

  fireEvent.click(screen.getByRole('button', { name: 'Publish batch' }))
  await waitFor(() => expect(stringsApi.publishCliPushBatch).toHaveBeenCalledTimes(1))
  await waitFor(() =>
    expect(stringsApi.cliPushBatch).toHaveBeenLastCalledWith('demo', 'push', {
      page: 2,
      page_size: 50,
    })
  )
  expect(vi.mocked(stringsApi.publishCliPushBatch).mock.calls[0][2]).toEqual({
    fingerprint: 'full-batch-fp',
    items: [
      {
        string_id: 's0',
        expected_source_text: 'Nguồn mới',
        translations: { en: 'Edited page 1' },
        scores: { en: null },
      },
      {
        string_id: 's50',
        expected_source_text: 'Nguồn mới',
        translations: { en: 'Edited page 2' },
        scores: { en: null },
      },
    ],
  })
})

it('uses proposal baselines for off-page AI translations without corrupting missing or publishable counts', async () => {
  const page1Entries = Array.from({ length: 50 }, (_, i) => ({
    ...entry(i),
    source_text: 'Same',
    published_source_text: 'Same',
    state: 'published' as const,
    has_unpublished_changes: false,
  }))
  const page1Batch: CliPushBatch = {
    items: page1Entries,
    fingerprint: 'fp-1',
    total: 52,
    page: 1,
    page_size: 50,
    counts: { new: 0, update: 0, removal: 0, noop: 52 },
    missing_count: 1, // only s51:ja is missing
    review_locales: ['en', 'ja'],
    batch_id: 'push',
    actor_label: 'Dev User',
    created_at: null,
    created_count: 0,
    updated_count: 52,
    excluded_count: 0,
  }
  vi.mocked(stringsApi.cliPushBatch).mockResolvedValue(structuredClone(page1Batch))
  vi.mocked(stringsApi.translateProposals).mockResolvedValue({
    items: [
      ...page1Entries.map((e) => ({
        ...proposal(Number(e.id.slice(1))),
        source_text: 'Same',
        translations: { en: 'Old', ja: '既存' },
        existing_translations: { en: 'Old', ja: '既存' },
        existing_publishable: false,
      })),
      {
        string_id: 's50',
        key: 'login.50',
        source_text: 'Same',
        status: 'public',
        translations: { en: 'Updated 50', ja: '既存' },
        existing_translations: { en: 'Old', ja: '既存' },
        existing_publishable: false,
      },
      {
        string_id: 's51',
        key: 'login.51',
        source_text: 'Same',
        status: 'public',
        translations: { en: 'Old', ja: '' },
        existing_translations: { en: 'Old', ja: '' },
        existing_publishable: false,
      },
    ],
    locales: ['en', 'ja'],
    job_id: null,
    total: 52,
    page: 1,
    page_size: 52,
  })

  show()
  await screen.findByText('52 strings in this batch')
  expect(screen.getByText(/1 missing translations/)).toBeDefined()

  fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
  await screen.findByText(/1 translations still need review/)
  // s50 had existing EN translation so missingCount stays 1 (not 0 or negative), and publishableCount is 1
  expect(screen.getByText(/1 missing translations/)).toBeDefined()
  expect(screen.getByText(/1 changed strings/)).toBeDefined()
})

it('removes only fully reverted off-page rows from the changed count', async () => {
  const items = Array.from({ length: 50 }, (_, i) => ({
    ...entry(i),
    published_source_text: entry(i).source_text,
    state: 'published' as const,
    has_unpublished_changes: false,
  }))
  vi.mocked(stringsApi.cliPushBatch).mockResolvedValue({
    ...batch,
    items,
    total: 53,
    page: 1,
    page_size: 50,
    counts: { new: 0, update: 3, removal: 0, noop: 50 },
    missing_count: 0,
  })
  vi.mocked(stringsApi.translateProposals).mockResolvedValue({
    items: [50, 51, 52].map((i): TranslateProposalItem => ({
      ...proposal(i),
      translations: { en: 'Old' },
      existing_translations: { en: 'Working edit', ja: '既存' },
      existing_publishable: true,
      published_translation_differences: i === 52 ? { en: 'Old', ja: 'Published' } : { en: 'Old' },
      publishable_without_translation_changes: i === 51,
    })),
    locales: ['en'],
    job_id: null,
    total: 53,
    page: 1,
    page_size: 53,
  })

  let clicked = false
  // Click on the first render of the loaded batch, before passive effects run.
  show(() => {
    if (clicked) return
    const translate = screen.queryByRole<HTMLButtonElement>('button', { name: 'Translate all' })
    if (!translate || translate.disabled) return
    expect(screen.getByText(/3 changed strings/)).toBeDefined()
    clicked = true
    translate.click()
  })
  await screen.findByText(/translations still need review/)
  expect(screen.getByText(/2 changed strings/)).toBeDefined()
})

it.each([false, true])('preserves drafts when proposals detect a stale batch (background: %s)', async (background) => {
  const detail = { code: 'publish_fingerprint_mismatch' }
  if (background) {
    vi.mocked(stringsApi.translateProposals).mockResolvedValue({
      items: [], locales: ['en', 'ja'], job_id: 'job', total: 1, page: 1, page_size: 1,
    })
    vi.mocked(jobsApi.get).mockResolvedValue({
      id: 'job',
      kind: 'translate_proposals',
      status: 'failed',
      result: { error: { status_code: 409, detail } },
      error: 'Changed',
      created_at: null,
      completed_at: null,
      progress: null,
    })
  } else {
    vi.mocked(stringsApi.translateProposals).mockRejectedValue(new ApiError(409, 'Changed', { detail }))
  }

  show()
  await loaded()
  const english = screen.getByRole<HTMLInputElement>('textbox', { name: 'EN translation for login.0' })
  fireEvent.change(english, { target: { value: 'My review' } })
  fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
  expect(stringsApi.translateProposals).toHaveBeenCalledWith(
    'demo',
    expect.objectContaining({ expected_batch_fingerprint: 'reviewed' })
  )
  await screen.findByText(/The batch changed.*Restart the workflow/)
  expect(english.value).toBe('My review')
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save as draft' }).disabled).toBe(true)
})

it('adopts updated fingerprint when browsing before editing, reuses cached pages, restarts cleanly from page 2, and clamps shrunk pages', async () => {
  const page1Entries = Array.from({ length: 50 }, (_, i) => entry(i))
  const page2Entries = Array.from({ length: 5 }, (_, i) => entry(50 + i))
  let currentFp = 'fp-initial'
  let currentTotal = 55

  vi.mocked(stringsApi.cliPushBatch).mockImplementation(async (_proj, _id, params) => {
    const p = params?.page ?? 1
    const items = p === 1 ? page1Entries.slice(0, currentTotal) : currentTotal > 50 ? page2Entries : []
    return structuredClone({
      items,
      fingerprint: currentFp,
      total: currentTotal,
      page: p,
      page_size: 50,
      counts: { new: 0, update: currentTotal, removal: 0, noop: 0 },
      missing_count: 0,
      review_locales: ['en', 'ja'],
      batch_id: 'push',
      actor_label: 'Dev User',
      created_at: null,
      created_count: 0,
      updated_count: currentTotal,
      excluded_count: 0,
    })
  })

  show()
  await screen.findByText('55 strings in this batch')

  // Simulate server batch changing BEFORE user edits, then turning to page 2
  currentFp = 'fp-newer'
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByRole('textbox', { name: 'EN translation for login.50' })

  // Page 2 -> Page 1 -> Page 2 with same fingerprint reuses cached page 2 without refetching
  fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
  await screen.findByRole('textbox', { name: 'EN translation for login.0' })
  const callsAfterBackToPage1 = vi.mocked(stringsApi.cliPushBatch).mock.calls.length
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByRole('textbox', { name: 'EN translation for login.50' })
  expect(vi.mocked(stringsApi.cliPushBatch).mock.calls.length).toBe(callsAfterBackToPage1)

  // Make an edit on page 2 and click Restart workflow -> returns to page 1 with a single fetch
  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.50' }), {
    target: { value: 'Discard me' },
  })
  fireEvent.click(screen.getByRole('button', { name: /Restart workflow/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Discard and restart' }))
  await waitFor(() =>
    expect(
      (screen.getByRole('textbox', { name: 'EN translation for login.0' }) as HTMLTextAreaElement)
        .disabled
    ).toBe(false)
  )
  expect(vi.mocked(stringsApi.cliPushBatch).mock.calls.length).toBe(callsAfterBackToPage1 + 1)

  // Go back to page 2, edit, and publish with fp-newer while batch shrinks to 40 on refresh -> clamps to page 1
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByRole('textbox', { name: 'EN translation for login.50' })
  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.50' }), {
    target: { value: 'Fresh edit' },
  })
  currentTotal = 40
  fireEvent.click(screen.getByRole('button', { name: 'Publish batch' }))
  await waitFor(() => expect(stringsApi.publishCliPushBatch).toHaveBeenCalledTimes(1))
  expect(vi.mocked(stringsApi.publishCliPushBatch).mock.calls[0][2].fingerprint).toBe('fp-newer')
  await screen.findByRole('textbox', { name: 'EN translation for login.0' })
})

it('locks the workspace on post-edit fingerprint drift and disables pagination when post-save refresh fails', async () => {
  const page1Entries = Array.from({ length: 50 }, (_, i) => entry(i))
  const page2Entries = Array.from({ length: 5 }, (_, i) => entry(50 + i))
  let currentFp = 'fp-1'

  vi.mocked(stringsApi.cliPushBatch).mockImplementation(async (_proj, _id, params) => {
    const p = params?.page ?? 1
    return structuredClone({
      items: p === 2 ? page2Entries : page1Entries,
      fingerprint: currentFp,
      total: 55,
      page: p,
      page_size: 50,
      counts: { new: 0, update: 55, removal: 0, noop: 0 },
      missing_count: 0,
      review_locales: ['en', 'ja'],
      batch_id: 'push',
      actor_label: 'Dev User',
      created_at: null,
      created_count: 0,
      updated_count: 55,
      excluded_count: 0,
    })
  })

  show()
  await screen.findByText('55 strings in this batch')

  // Edit on page 1, then server fingerprint drifts before clicking Next page -> stale error locks workflow
  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.0' }), {
    target: { value: 'Local edit' },
  })
  currentFp = 'fp-2'
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByText('The batch changed. Restart the workflow to review the latest content.')
  expect((screen.getByRole('button', { name: 'Publish batch' }) as HTMLButtonElement).disabled).toBe(true)
  expect((screen.getByRole('button', { name: 'Next page' }) as HTMLButtonElement).disabled).toBe(true)
  expect((screen.getByRole('button', { name: 'Previous page' }) as HTMLButtonElement).disabled).toBe(true)

  // Restart, edit, save draft, and fail post-save refresh -> pagination stays disabled while stale
  fireEvent.click(screen.getByRole('button', { name: /Restart workflow/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Discard and restart' }))
  await waitFor(() => {
    expect(
      (screen.getByRole('textbox', { name: 'EN translation for login.0' }) as HTMLTextAreaElement)
        .disabled
    ).toBe(false)
    expect((screen.getByRole('button', { name: 'Next page' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  })
  vi.mocked(stringsApi.cliPushBatch).mockRejectedValueOnce(new Error('Refresh offline'))
  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.0' }), {
    target: { value: 'Saved edit' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Save as draft' }))
  await screen.findByRole('button', { name: 'Reload batch' })
  expect((screen.getByRole('button', { name: 'Next page' }) as HTMLButtonElement).disabled).toBe(true)
})

it('disables Save as draft when a staged AI cell is manually reverted back to its original value', async () => {
  vi.mocked(stringsApi.translateProposals).mockResolvedValueOnce({
    items: [{ ...proposal(), translations: { en: 'Generated', ja: '既存' } }],
    locales: ['en', 'ja'],
    job_id: null,
    total: 1,
    page: 1,
    page_size: 50,
  })
  show()
  await loaded()
  fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
  await screen.findByText(/Translations are ready for review/)
  expect((screen.getByRole('button', { name: 'Save as draft' }) as HTMLButtonElement).disabled).toBe(false)

  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.0' }), {
    target: { value: 'Old' },
  })
  expect((screen.getByRole('button', { name: 'Save as draft' }) as HTMLButtonElement).disabled).toBe(true)
})

it('refreshes page 1 cleanly when an unedited batch shrinks to fewer pages before clicking Next page', async () => {
  const initialPage1 = Array.from({ length: 50 }, (_, i) => entry(i))
  const shrunkPage1 = Array.from({ length: 40 }, (_, i) => entry(i))
  let shrunk = false

  vi.mocked(stringsApi.cliPushBatch).mockImplementation(async (_proj, _id, params) => {
    const p = params?.page ?? 1
    if (!shrunk) {
      return structuredClone({
        items: p === 2 ? Array.from({ length: 5 }, (_, i) => entry(50 + i)) : initialPage1,
        fingerprint: 'fp-1',
        total: 55,
        page: p,
        page_size: 50,
        counts: { new: 0, update: 55, removal: 0, noop: 0 },
        missing_count: 0,
        review_locales: ['en', 'ja'],
        batch_id: 'push',
        actor_label: 'Dev User',
        created_at: null,
        created_count: 0,
        updated_count: 55,
        excluded_count: 0,
      })
    }
    return structuredClone({
      items: p === 1 ? shrunkPage1 : [],
      fingerprint: 'fp-shrunk',
      total: 40,
      page: p,
      page_size: 50,
      counts: { new: 0, update: 40, removal: 0, noop: 0 },
      missing_count: 0,
      review_locales: ['en', 'ja'],
      batch_id: 'push',
      actor_label: 'Dev User',
      created_at: null,
      created_count: 0,
      updated_count: 40,
      excluded_count: 0,
    })
  })

  show()
  await screen.findByText('55 strings in this batch')

  shrunk = true
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByText('40 strings in this batch')
  await screen.findByRole('textbox', { name: 'EN translation for login.0' })
  expect(screen.queryByText(/The batch changed/)).toBeNull()
  expect(screen.getByText('40 strings in this batch')).toBeDefined()
})

it('marks the workspace stale when an edited batch shrinks to fewer pages before clicking Next page', async () => {
  const initialPage1 = Array.from({ length: 50 }, (_, i) => entry(i))
  let shrunk = false

  vi.mocked(stringsApi.cliPushBatch).mockImplementation(async (_proj, _id, params) => {
    const p = params?.page ?? 1
    return structuredClone({
      items: !shrunk ? (p === 2 ? Array.from({ length: 5 }, (_, i) => entry(50 + i)) : initialPage1) : [],
      fingerprint: shrunk ? 'fp-shrunk' : 'fp-1',
      total: shrunk ? 40 : 55,
      page: p,
      page_size: 50,
      counts: { new: 0, update: shrunk ? 40 : 55, removal: 0, noop: 0 },
      missing_count: 0,
      review_locales: ['en', 'ja'],
      batch_id: 'push',
      actor_label: 'Dev User',
      created_at: null,
      created_count: 0,
      updated_count: shrunk ? 40 : 55,
      excluded_count: 0,
    })
  })

  show()
  await screen.findByText('55 strings in this batch')

  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.0' }), {
    target: { value: 'Local edit' },
  })
  shrunk = true
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByText('The batch changed. Restart the workflow to review the latest content.')
  expect((screen.getByRole('button', { name: 'Publish batch' }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.queryByRole('button', { name: 'Next page' })).toBeNull()
})

it('caches a server-clamped post-save refresh under the resolved page without an extra fetch', async () => {
  const page1Entries = Array.from({ length: 50 }, (_, i) => entry(i))
  const page2Entries = Array.from({ length: 5 }, (_, i) => entry(50 + i))
  let shrunk = false

  vi.mocked(stringsApi.cliPushBatch).mockImplementation(async (_proj, _id, params) => {
    const requested = params?.page ?? 1
    if (shrunk) {
      return structuredClone({
        items: page1Entries.slice(0, 40),
        fingerprint: 'fp-after',
        total: 40,
        page: 1,
        page_size: 50,
        counts: { new: 0, update: 40, removal: 0, noop: 0 },
        missing_count: 0,
        review_locales: ['en', 'ja'],
        batch_id: 'push',
        actor_label: 'Dev User',
        created_at: null,
        created_count: 0,
        updated_count: 40,
        excluded_count: 0,
      })
    }
    return structuredClone({
      items: requested === 2 ? page2Entries : page1Entries,
      fingerprint: 'fp-1',
      total: 55,
      page: requested,
      page_size: 50,
      counts: { new: 0, update: 55, removal: 0, noop: 0 },
      missing_count: 0,
      review_locales: ['en', 'ja'],
      batch_id: 'push',
      actor_label: 'Dev User',
      created_at: null,
      created_count: 0,
      updated_count: 55,
      excluded_count: 0,
    })
  })

  show()
  await screen.findByText('55 strings in this batch')
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByRole('textbox', { name: 'EN translation for login.50' })
  fireEvent.change(screen.getByRole('textbox', { name: 'EN translation for login.50' }), {
    target: { value: 'Edited' },
  })

  const callsBeforeSave = vi.mocked(stringsApi.cliPushBatch).mock.calls.length
  shrunk = true
  fireEvent.click(screen.getByRole('button', { name: 'Save as draft' }))
  await screen.findByText('40 strings in this batch')
  await screen.findByRole('textbox', { name: 'EN translation for login.0' })
  expect(vi.mocked(stringsApi.cliPushBatch).mock.calls.length).toBe(callsBeforeSave + 1)
})

it('reuses a server-clamped response without a second fetch when an unedited batch shrinks before Next page', async () => {
  const page1Entries = Array.from({ length: 50 }, (_, i) => entry(i))
  let shrunk = false

  vi.mocked(stringsApi.cliPushBatch).mockImplementation(async (_proj, _id, params) => {
    const requested = params?.page ?? 1
    if (shrunk) {
      return structuredClone({
        items: page1Entries.slice(0, 40),
        fingerprint: 'fp-shrunk',
        total: 40,
        page: 1,
        page_size: 50,
        counts: { new: 0, update: 40, removal: 0, noop: 0 },
        missing_count: 0,
        review_locales: ['en', 'ja'],
        batch_id: 'push',
        actor_label: 'Dev User',
        created_at: null,
        created_count: 0,
        updated_count: 40,
        excluded_count: 0,
      })
    }
    return structuredClone({
      items: requested === 2 ? [entry(50)] : page1Entries,
      fingerprint: 'fp-1',
      total: 51,
      page: requested,
      page_size: 50,
      counts: { new: 0, update: 51, removal: 0, noop: 0 },
      missing_count: 0,
      review_locales: ['en', 'ja'],
      batch_id: 'push',
      actor_label: 'Dev User',
      created_at: null,
      created_count: 0,
      updated_count: 51,
      excluded_count: 0,
    })
  })

  show()
  await screen.findByText('51 strings in this batch')
  const callsBeforeNext = vi.mocked(stringsApi.cliPushBatch).mock.calls.length

  shrunk = true
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByText('40 strings in this batch')
  expect(screen.getByRole('textbox', { name: 'EN translation for login.0' })).toBeDefined()
  expect(vi.mocked(stringsApi.cliPushBatch).mock.calls.length).toBe(callsBeforeNext + 1)
})
