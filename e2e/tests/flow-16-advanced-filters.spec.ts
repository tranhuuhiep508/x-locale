import { test, expect, type Page } from '../fixtures'
import {
  createStringViaApi,
  deleteStringViaApi,
  publishStringsViaApi,
  seedPublicWithUnpublishedSource,
} from '../helpers/api'
import { resetDemoDatabase } from '../helpers/database'
import { cancelPublish, openStringEditor, saveStringForm, searchStrings, setStatusFilter } from '../helpers/strings'

test.beforeAll(() => {
  resetDemoDatabase()
})

async function seedFilterProject(page: Page) {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible()
  const projectResponse = await page.request.post('/api/projects', {
    data: {
      name: `Filter E2E ${Date.now()}`,
      base_language: 'vi',
      target_languages: ['en', 'fr'],
      layout: 'modular',
    },
  })
  expect(projectResponse.status()).toBe(201)
  const project = await projectResponse.json()
  const base = `/api/projects/${project.id}`
  const moduleResponse = await page.request.post(`${base}/modules`, {
    data: { slug: 'common', name: 'Common' },
  })
  expect(moduleResponse.status()).toBe(201)
  const module = await moduleResponse.json()
  const tagResponse = await page.request.post(`${base}/tags`, {
    data: { name: 'Featured', color: '#123456' },
  })
  expect(tagResponse.status()).toBe(201)
  const tag = await tagResponse.json()
  const entries: Record<string, { id: string }> = {}
  const fixtures = [
    { key: 'unassigned', translations: { en: 'Ready', fr: '   ' } },
    { key: 'empty', translations: { en: '   ', fr: '' } },
    {
      key: 'assigned',
      translations: { en: 'Ready', fr: 'Prêt' },
      module_id: module.id,
      tag_ids: [tag.id],
      status: 'public',
    },
    { key: 'tagged', translations: { en: 'Ready', fr: '' }, tag_ids: [tag.id] },
  ]
  for (const fixture of fixtures) {
    const response = await page.request.post(`${base}/strings`, {
      data: { ...fixture, source_text: fixture.key },
    })
    expect(response.status()).toBe(201)
    entries[fixture.key] = await response.json()
  }
  const stringsUrl = `/projects/${project.slug}/strings?page_size=50`
  await page.goto(stringsUrl)
  await expect(stringRow(page, 'unassigned')).toBeVisible()
  return { project, module, tag, entries, stringsUrl }
}

function stringRow(page: Page, key: string) {
  return page.getByRole('row').filter({ has: page.getByText(key, { exact: true }) })
}

async function chooseSelect(page: Page, label: string, option: string) {
  await page.getByRole('combobox', { name: label, exact: true }).click()
  await page.getByRole('option', { name: option, exact: true }).click()
}

async function chooseOrganization(page: Page, label: string, option: string) {
  await page.getByRole('button', { name: label, exact: true }).click()
  const list = page.getByRole('list', { name: `${label} options`, exact: true })
  await list.getByRole('button', { name: option, exact: true }).click()
  await expect(list).toBeHidden()
}

async function expectParam(page: Page, name: string, value: string | null) {
  await expect.poll(() => new URL(page.url()).searchParams.get(name)).toBe(value)
}

test('combined advanced filters survive reload and Clear retains page size', async ({ page }) => {
  await seedFilterProject(page)
  await setStatusFilter(page, 'Draft')
  await chooseOrganization(page, 'Module', 'Unassigned')
  await chooseOrganization(page, 'Tag', 'Untagged')
  await chooseSelect(page, 'Translation', 'Complete en')
  await page.getByRole('button', { name: 'Time', exact: true }).click()
  await page.getByRole('button', { name: 'Last 7 days', exact: true }).click()

  for (const [name, value] of Object.entries({
    state: 'draft',
    unassigned_module: 'true',
    untagged: 'true',
    complete_locale: 'en',
    period: '7d',
    page_size: '50',
  })) {
    await expectParam(page, name, value)
  }
  await expect(stringRow(page, 'unassigned')).toBeVisible()
  for (const key of ['empty', 'assigned', 'tagged']) {
    await expect(stringRow(page, key)).toHaveCount(0)
  }

  const filteredUrl = page.url()
  await page.reload()
  await expect(page).toHaveURL(filteredUrl)
  await expect(page.getByRole('button', { name: 'Status', exact: true })).toContainText('Draft')
  await expect(page.getByRole('button', { name: 'Module', exact: true })).toContainText('Unassigned')
  await expect(page.getByRole('button', { name: 'Tag', exact: true })).toContainText('Untagged')
  await expect(page.getByRole('combobox', { name: 'Translation', exact: true })).toContainText('Complete en')
  await expect(page.getByRole('button', { name: 'Last 7 days', exact: true })).toBeVisible()
  await expect(stringRow(page, 'unassigned')).toBeVisible()

  await page.getByRole('button', { name: 'Clear', exact: true }).click()
  for (const name of [
    'state', 'unassigned_module', 'untagged', 'complete_locale', 'period',
  ]) {
    await expectParam(page, name, null)
  }
  await expectParam(page, 'page_size', '50')
  await expectParam(page, 'page', '1')
  for (const key of ['unassigned', 'empty', 'assigned', 'tagged']) {
    await expect(stringRow(page, key)).toBeVisible()
  }
  await expect(page.getByRole('button', { name: 'Clear', exact: true })).toBeHidden()
})

test('switching exclusive filter choices removes their previous URL fields', async ({ page }) => {
  const { module, tag } = await seedFilterProject(page)
  const filterErrors: string[] = []
  page.on('response', (response) => {
    if (response.url().includes('/strings') && response.status() >= 400) {
      filterErrors.push(`${response.status()} ${response.url()}`)
    }
  })

  await chooseOrganization(page, 'Module', 'Unassigned')
  await expectParam(page, 'unassigned_module', 'true')
  await chooseOrganization(page, 'Module', 'Common')
  await expectParam(page, 'module', module.id)
  await expectParam(page, 'unassigned_module', null)

  await chooseOrganization(page, 'Tag', 'Untagged')
  await expectParam(page, 'untagged', 'true')
  await chooseOrganization(page, 'Tag', 'Featured')
  await expectParam(page, 'tag', tag.id)
  await expectParam(page, 'untagged', null)

  await chooseSelect(page, 'Translation', 'Missing any target')
  await expectParam(page, 'missing_any', 'true')
  await chooseSelect(page, 'Translation', 'Missing en')
  await expect(page.getByRole('combobox', { name: 'Translation', exact: true })).toContainText('Missing en')
  await expectParam(page, 'missing_locale', 'en')
  await expectParam(page, 'missing_any', null)
  await chooseSelect(page, 'Translation', 'Complete en')
  await expect(page.getByRole('combobox', { name: 'Translation', exact: true })).toContainText('Complete en')
  await expectParam(page, 'complete_locale', 'en')
  await expectParam(page, 'missing_locale', null)
  await expectParam(page, 'missing_any', null)

  await setStatusFilter(page, 'Published')
  await expectParam(page, 'state', 'published')

  await page.getByRole('button', { name: 'Time', exact: true }).click()
  await page.getByRole('button', { name: 'Last 30 days', exact: true }).click()
  await expectParam(page, 'period', '30d')
  await expect(stringRow(page, 'assigned')).toBeVisible()
  expect(filterErrors).toEqual([])
})

test('legacy updated_within_days bookmark still filters', async ({ page }) => {
  await seedFilterProject(page)
  const url = new URL(page.url())
  url.searchParams.set('updated_within_days', '7')
  await page.goto(url.toString())
  await expectParam(page, 'updated_within_days', '7')
  await expect(page.getByRole('button', { name: 'Last 7 days', exact: true })).toBeVisible()
  await expect(stringRow(page, 'assigned')).toBeVisible()
  await expect(stringRow(page, 'old')).toHaveCount(0)
})

test('filtered publish preview contains the same strings as the grid', async ({ page }) => {
  const { project, entries, stringsUrl } = await seedFilterProject(page)
  const response = await page.request.patch(
    `/api/projects/${project.id}/strings/${entries.assigned.id}`,
    { data: { source_text: 'Changed assigned source' } },
  )
  expect(response.ok()).toBeTruthy()
  await page.goto(stringsUrl)
  await setStatusFilter(page, 'Changed')
  await chooseOrganization(page, 'Module', 'Common')
  await chooseOrganization(page, 'Tag', 'Featured')
  await chooseSelect(page, 'Translation', 'Complete en')
  await page.getByRole('button', { name: 'Time', exact: true }).click()
  await page.getByRole('button', { name: 'Last 7 days', exact: true }).click()
  await expect(stringRow(page, 'assigned')).toBeVisible()
  await expect(stringRow(page, 'unassigned')).toHaveCount(0)

  const previewResponse = page.waitForResponse(
    (res) => res.request().method() === 'POST' && res.url().endsWith('/strings/publish-preview'),
  )
  await page.getByRole('button', { name: 'Review publish changes' }).click()
  const preview = await previewResponse
  expect(preview.ok()).toBeTruthy()
  const previewFilter = preview.request().postDataJSON().filter
  expect(previewFilter).toMatchObject({
    state: 'changed',
    complete_locale: 'en',
  })
  expect(previewFilter.since).toBeTruthy()
  expect(previewFilter.updated_within_days).toBeUndefined()
  expect((await preview.json()).items.map((item: { id: string }) => item.id)).toEqual([entries.assigned.id])
  await expect(page.getByRole('heading', { name: 'Publish preview' })).toBeVisible()
  await page.getByRole('dialog').filter({ hasText: 'Publish preview' }).getByRole('button', { name: 'Cancel' }).click()
})

test('clearing a stored tab makes the locale missing without creating a publication change', async ({ page }) => {
  const { project } = await seedFilterProject(page)
  const entry = await createStringViaApi(page, project.id, {
    key: 'blank-target', source_text: 'Source', status: 'public', translations: { en: '\t', fr: 'Prêt' },
  })
  await openStringEditor(page, entry.key)
  const english = page.getByLabel('en', { exact: true })
  await expect(english).toHaveValue('\t')
  await english.fill('')
  await saveStringForm(page, 'edit')
  const stored = await page.request.get(`/api/projects/${project.id}/strings/${entry.id}`)
  expect(await stored.json()).toMatchObject({
    state: 'published',
    translations: expect.arrayContaining([expect.objectContaining({ locale: 'en', value: '', published_value: '\t' })]),
  })
  await chooseSelect(page, 'Translation', 'Missing en')
  await expect(stringRow(page, entry.key)).toBeVisible()
  const response = page.waitForResponse((res) => res.url().endsWith('/translate/missing'))
  await page.getByRole('button', { name: 'Translate missing', exact: true }).click()
  expect((await (await response).json()).items).toMatchObject([{ string_id: entry.id, translations: { en: '' } }])
})

test('Translate missing honors combined grid filters through generation and Apply', async ({ page }) => {
  const { project, entries } = await seedFilterProject(page)
  await setStatusFilter(page, 'Changed', 'Draft')
  await chooseOrganization(page, 'Module', 'Unassigned')
  await chooseOrganization(page, 'Tag', 'Untagged')
  await chooseSelect(page, 'Translation', 'Complete en')
  await page.getByRole('button', { name: 'Time', exact: true }).click()
  await page.getByRole('button', { name: 'Last 7 days', exact: true }).click()
  await expect(stringRow(page, 'unassigned')).toBeVisible()
  await expect(stringRow(page, 'empty')).toHaveCount(0)

  const missingResponse = page.waitForResponse(
    (res) => res.request().method() === 'POST' && res.url().endsWith('/translate/missing'),
  )
  await page.getByRole('button', { name: 'Translate missing', exact: true }).click()
  const missing = await missingResponse
  expect(missing.ok()).toBeTruthy()
  const missingBody = missing.request().postDataJSON()
  expect(missingBody).toMatchObject({
    state: 'draft,changed',
    unassigned_module: true,
    untagged: true,
    complete_locale: 'en',
  })
  expect(missingBody.since).toBeTruthy()
  expect(missingBody.updated_within_days).toBeUndefined()
  const queue = await missing.json()
  expect(queue.total).toBe(1)
  expect(queue.items.map((item: { string_id: string }) => item.string_id)).toEqual([entries.unassigned.id])
  expect(queue.items[0].translations).toEqual({ fr: '' })

  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'Missing Translations' })).toBeVisible()
  await expect(dialog.locator('li[id^="proposal-"]')).toHaveCount(1)
  await dialog.getByRole('button', { name: 'Translate', exact: true }).click()
  const apply = dialog.getByRole('button', { name: 'Save as draft', exact: true })
  await expect(apply).toBeEnabled()
  const originalUrl = page.url()
  const refreshedResponse = page.waitForResponse(
    (res) => res.request().method() === 'POST' && res.url().endsWith('/translate/missing'),
  )
  await apply.click()
  const refreshed = await refreshedResponse
  expect(refreshed.request().postDataJSON()).toEqual(missingBody)
  expect((await refreshed.json()).total).toBe(0)
  await expect(dialog.getByText('No missing translations remain', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(originalUrl)
  await expect(page.getByText('Translations saved as draft. Public translations are unchanged.', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Done', exact: true }).click()

  const stored = await page.request.get(`/api/projects/${project.id}/strings`)
  expect(stored.ok()).toBeTruthy()
  const items = (await stored.json()).items
  const translated = items.find((item: { id: string }) => item.id === entries.unassigned.id)
  expect(translated.status).toBe('draft')
  expect(translated.translations.find((t: { locale: string }) => t.locale === 'en').value).toBe('Ready')
  expect(translated.translations.find((t: { locale: string }) => t.locale === 'fr').value).toBeTruthy()
  for (const key of ['empty', 'tagged']) {
    const outside = items.find((item: { id: string }) => item.id === entries[key].id)
    expect(outside.translations.find((t: { locale: string }) => t.locale === 'fr').value).toBe('')
  }
})

async function seedLifecycleProject(page: Page) {
  const { project, entries, stringsUrl } = await seedFilterProject(page)
  // Keep both never-published drafts and a draft with a matching old snapshot.
  await publishStringsViaApi(page, project.id, [entries.tagged.id])
  const unpublish = await page.request.post(`/api/projects/${project.id}/strings/batch`, {
    data: { action: 'unpublish', string_ids: [entries.tagged.id] },
  })
  expect(unpublish.ok()).toBeTruthy()
  entries.revised = await seedPublicWithUnpublishedSource(page, project.id, 'revised', 'Old', 'New')
  entries.retiring = await createStringViaApi(page, project.id, {
    key: 'retiring', source_text: 'Remove on publish', status: 'public',
  })
  entries.archived = await createStringViaApi(page, project.id, {
    key: 'archived', source_text: 'Already gone',
  })
  await deleteStringViaApi(page, project.id, entries.retiring.id)
  await deleteStringViaApi(page, project.id, entries.archived.id)
  await page.goto(stringsUrl)
  await expect(stringRow(page, 'revised')).toBeVisible()
  return { entries, stringsUrl }
}

async function expectGridKeys(page: Page, keys: string[]) {
  await expect(page.getByRole('button', { name: /^Copy key / })).toHaveCount(keys.length)
  for (const key of keys) await expect(stringRow(page, key)).toBeVisible()
}

const drafts = ['empty', 'tagged', 'unassigned']
const needsPublish = [...drafts, 'revised', 'retiring']
const allVisible = [...needsPublish, 'assigned']

test('Status combines lifecycle states, including Deleted only when selected', async ({ page }) => {
  await seedLifecycleProject(page)
  await expectGridKeys(page, allVisible)
  const review = page.getByRole('button', { name: 'Review publish changes' })
  await expect(review).toBeHidden()
  for (const [key, label] of [
    ['empty', 'Draft'], ['tagged', 'Draft'], ['assigned', 'Published'],
    ['revised', 'Changed'], ['retiring', 'Deleting'],
  ]) {
    await expect(stringRow(page, key).getByRole('switch', { name: label, exact: true })).toBeVisible()
  }
  await expect(stringRow(page, 'retiring').getByRole('switch')).toBeDisabled()

  const status = page.getByRole('button', { name: 'Status', exact: true })
  await status.click()
  const menu = page.getByRole('menu')
  await expect(menu.getByRole('menuitemcheckbox')).toHaveCount(5)
  await expect(menu.getByText('Needs publish')).toHaveCount(0)
  const option = (name: string) => menu.getByRole('menuitemcheckbox', { name, exact: true })
  for (const name of ['Deleting', 'Changed']) {
    await option(name).click()
    await expect(option(name)).toBeChecked()
  }
  await page.keyboard.press('Escape')
  await expectParam(page, 'state', 'changed,deleting')
  await expectGridKeys(page, ['revised', 'retiring'])
  await expect(review).toBeVisible()
  await page.reload()
  await status.click()
  await expect(option('Changed')).toBeChecked()
  await expect(option('Deleting')).toBeChecked()
  await option('Deleting').click()
  await expect(option('Deleting')).not.toBeChecked()
  await option('Deleted').click()
  await expect(option('Deleted')).toBeChecked()
  await page.keyboard.press('Escape')
  await expectParam(page, 'state', 'changed,deleted')
  await expectGridKeys(page, ['revised', 'archived'])
  await expect(review).toBeHidden()
  await expect(stringRow(page, 'archived').getByRole('switch', { name: 'Deleted' })).toBeDisabled()
  for (const [key, label] of [['revised', 'Changed'], ['archived', 'Deleted']]) {
    const cell = page.getByRole('cell').filter({ has: page.getByRole('button', { name: `Copy key ${key}` }) })
    await expect(cell.getByText(label, { exact: true })).toBeVisible()
  }
  await setStatusFilter(page, 'All')
  await expectParam(page, 'state', null)
  await expectGridKeys(page, allVisible)
})

test('Needs publish shows every draft, edit and queued removal in the grid and preview', async ({ page }) => {
  const { entries } = await seedLifecycleProject(page)
  const views = page.getByRole('group', { name: 'Quick views' })
  const pending = views.getByRole('button', { name: 'Needs publish 5', exact: true })
  await pending.click()
  await expect(pending).toHaveAttribute('aria-pressed', 'true')
  await expectParam(page, 'state', 'draft,changed,deleting')
  await expectGridKeys(page, needsPublish)

  const response = page.waitForResponse((res) => res.url().endsWith('/strings/publish-preview'))
  await page.getByRole('button', { name: 'Review publish changes' }).click()
  const preview = await response
  expect(preview.ok()).toBeTruthy()
  expect(preview.request().postDataJSON().filter.state).toBe('draft,changed,deleting')
  expect((await preview.json()).items.map((item: { id: string }) => item.id).sort())
    .toEqual(needsPublish.map((key) => entries[key].id).sort())
  await expect(page.getByRole('region', { name: 'New to public' }).locator('code')).toHaveText(drafts)
  await expect(page.getByRole('region', { name: 'Content updates' }).locator('code')).toHaveText(['revised'])
  await expect(page.getByRole('region', { name: 'Removals' }).locator('code')).toHaveText(['retiring'])
  await cancelPublish(page)

  const deleted = views.getByRole('button', { name: 'Deleted', exact: true })
  await deleted.click()
  await expect(deleted).toHaveAttribute('aria-pressed', 'true')
  await expectParam(page, 'state', 'deleted')
  await expectGridKeys(page, ['archived'])
  await views.getByRole('button', { name: 'All strings' }).click()
  await expectParam(page, 'state', null)
  await expectGridKeys(page, allVisible)
})

test('legacy bookmarks issue one canonical state filter and retain it when sorting', async ({ page }) => {
  const { stringsUrl } = await seedLifecycleProject(page)
  const cases: [string, string, string[]][] = [
    ['deleted=true', 'deleted', ['archived']],
    ['pending_delete=true', 'deleting', ['retiring']],
    ['never_published=true', 'draft', drafts],
    ['status=draft', 'draft', drafts],
    ['has_unpublished_changes=true', 'draft,changed,deleting', needsPublish],
    ['status=public', 'published,changed,deleting', ['assigned', 'revised', 'retiring']],
    ['status=public&has_unpublished_changes=true', 'changed,deleting', ['revised', 'retiring']],
  ]
  for (const [legacy, state, keys] of cases) {
    const gridRequest = page.waitForRequest((request) => {
      const url = new URL(request.url())
      return url.pathname.startsWith('/api/') && url.pathname.endsWith('/strings')
        && url.searchParams.get('page_size') === '50' && !url.searchParams.has('order')
    })
    await page.goto(`${stringsUrl}&${legacy}`)
    const params = new URL((await gridRequest).url()).searchParams
    expect(params.getAll('state')).toEqual([state])
    const legacyNames = [...new URLSearchParams(legacy).keys()]
    for (const name of legacyNames) expect(params.has(name)).toBe(false)
    await expectGridKeys(page, keys)
    await page.getByRole('button', { name: 'Key', exact: true }).click()
    await expectParam(page, 'order', 'desc')
    await expectParam(page, 'state', state)
    for (const name of legacyNames) await expectParam(page, name, null)
    await setStatusFilter(page, 'All')
    await expectParam(page, 'state', null)
    await expectGridKeys(page, allVisible)
  }
})

test('incompatible legacy filters cannot open a broader publish review', async ({ page }) => {
  const { stringsUrl } = await seedLifecycleProject(page)
  for (const legacy of [
    'status=draft&pending_delete=true',
    'status=public&never_published=true',
    'pending_delete=true&has_unpublished_changes=false',
  ]) {
    await page.goto(`${stringsUrl}&${legacy}`)
    await expect(page.getByText('Invalid string filters')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Review publish changes' })).toHaveCount(0)
    await page.getByRole('link', { name: 'Clear filters' }).click()
    await expectGridKeys(page, allVisible)
  }
})

test('leaving a saved string by search or filter drops stale lifecycle filters', async ({ page }) => {
  const { entries, stringsUrl } = await seedFilterProject(page)
  const url = `${stringsUrl}&saved_string=${entries.tagged.id}&state=deleted&pending_delete=true&status=public`
  await page.goto(url)
  await expectGridKeys(page, ['tagged'])
  await searchStrings(page, 'assigned')
  await expectGridKeys(page, ['assigned', 'unassigned'])
  for (const name of ['saved_string', 'state', 'pending_delete', 'status']) await expectParam(page, name, null)

  await page.goto(url)
  await expectGridKeys(page, ['tagged'])
  await chooseSelect(page, 'Translation', 'Complete en')
  await expectGridKeys(page, ['assigned', 'unassigned', 'tagged'])
  for (const name of ['saved_string', 'state', 'pending_delete', 'status']) await expectParam(page, name, null)
})
