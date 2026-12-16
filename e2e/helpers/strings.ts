import { expect, type Page } from '@playwright/test'

const publishOnSave = new WeakMap<Page, boolean>()

export async function openDemoStrings(page: Page) {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible()
  await page.getByRole('link', { name: 'Demo App' }).click()
  await expect(page).toHaveURL(/\/projects\/[^/]+\/strings/)
}

export async function searchStrings(page: Page, query: string) {
  await ensureStringsPage(page)
  const search = page.getByRole('textbox', { name: 'Search strings' })
  await search.fill(query)
  await expect
    .poll(async () => {
      const url = new URL(page.url())
      return url.searchParams.get('q') ?? ''
    })
    .toBe(query)
}

export async function clearStringSearch(page: Page) {
  const clear = page.getByRole('button', { name: 'Clear search' })
  if (await clear.isVisible()) {
    await clear.click()
  } else {
    await page.getByRole('textbox', { name: 'Search strings' }).fill('')
  }
}

export async function openAddStringDialog(page: Page) {
  await page.getByRole('button', { name: 'Add string' }).first().click()
  await page.getByRole('menuitem', { name: 'Add single string' }).click()
  await expect(page.getByRole('heading', { name: 'Add string' })).toBeVisible()
}

export async function openAddManyDialog(page: Page) {
  await page.getByRole('button', { name: 'Add string' }).first().click()
  await page.getByRole('menuitem', { name: 'Add many' }).click()
  await expect(page.getByRole('heading', { name: 'Add many' })).toBeVisible()
}

export async function openStringEditor(page: Page, key: string) {
  await searchStrings(page, key)
  const row = page.getByRole('row').filter({ hasText: key }).first()
  await expect(row).toBeVisible()
  await row.click()
  await expect(page.getByRole('heading', { name: 'Edit string' })).toBeVisible()
}

export async function openRowActions(page: Page, key: string) {
  const row = page.getByRole('row').filter({ hasText: key }).first()
  await row.getByRole('button', { name: 'Row actions' }).click()
}

type StringStatus = 'Draft' | 'Published' | 'Changed' | 'Deleting' | 'Deleted'

export async function setStatusFilter(page: Page, ...statuses: ['All'] | [StringStatus, ...StringStatus[]]) {
  const trigger = page.getByRole('button', { name: 'Status', exact: true })
  await trigger.click()
  if (statuses[0] === 'All') {
    await page.getByRole('menuitem', { name: 'All', exact: true }).click()
  } else {
    for (const status of statuses) {
      const item = page.getByRole('menuitemcheckbox', { name: status, exact: true })
      await item.click()
      await expect(item).toBeChecked()
    }
    await page.keyboard.press('Escape')
  }
  // Wait for the modal menu to release the catalog before another helper checks it.
  await expect(trigger).toBeVisible()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
}

export async function dismissBlockingDialogs(page: Page) {
  const publish = page.getByRole('dialog').filter({ hasText: 'Publish preview' })
  if (await publish.isVisible().catch(() => false)) {
    await publish.getByRole('button', { name: 'Cancel' }).click()
  }
  const editor = page.getByRole('heading', { name: 'Edit string' })
  if (await editor.isVisible().catch(() => false)) {
    await page.getByRole('button', { name: 'Cancel' }).click()
  }
}

export async function ensureStringsPage(page: Page) {
  await dismissBlockingDialogs(page)
  const addButton = page.getByRole('button', { name: 'Add string' })
  if (await addButton.isVisible().catch(() => false)) {
    return
  }
  const projectMatch = page.url().match(/\/projects\/([^/]+)/)
  if (projectMatch) {
    await page.goto(`/projects/${projectMatch[1]}/strings`)
  } else {
    await openDemoStrings(page)
  }
  await expect(page.getByRole('button', { name: 'Add string' })).toBeVisible()
}

export async function createInlineModule(page: Page, slug: string, name: string) {
  const addDialog = page.getByRole('dialog').filter({ hasText: 'Add string' })
  await addDialog.getByRole('button', { name: 'New' }).first().click()
  const popover = page.getByRole('dialog').filter({ hasText: 'New module' })
  await expect(popover).toBeVisible()
  await popover.getByLabel('Slug').fill(slug)
  await popover.getByLabel('Name').fill(name)
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().includes('/modules') &&
        response.ok(),
    ),
    popover.getByRole('button', { name: 'Create', exact: true }).click(),
  ])
  await expect(popover).toBeHidden()
  await expect(page.getByRole('heading', { name: 'Add string' })).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Module' })).toContainText(name)
}

export async function createInlineTag(page: Page, name: string) {
  const addDialog = page.getByRole('dialog').filter({ hasText: 'Add string' })
  await addDialog.getByRole('button', { name: 'New' }).last().click()
  const popover = page.getByRole('dialog').filter({ hasText: 'New tag' })
  await expect(popover).toBeVisible()
  await popover.getByLabel('Name').fill(name)
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().includes('/tags') &&
        response.ok(),
    ),
    popover.getByRole('button', { name: 'Create', exact: true }).click(),
  ])
  await expect(popover).toBeHidden()
  await expect(page.getByRole('heading', { name: 'Add string' })).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Tag' })).toContainText(name)
}

export async function fillStringForm(
  page: Page,
  values: { key: string; source: string; published?: boolean },
) {
  const dialog = page.getByRole('dialog').filter({
    has: page.getByRole('heading', { name: /^(Add|Edit) string$/ }),
  })
  await dialog.getByLabel('Key', { exact: true }).fill(values.key)
  await dialog.getByLabel('Source text').fill(values.source)
  publishOnSave.set(page, values.published === true)
}

export async function saveStringForm(page: Page, _mode: 'create' | 'edit' = 'create') {
  const publish = publishOnSave.get(page) ?? false
  publishOnSave.delete(page)
  if (publish) {
    await page.getByRole('button', { name: /^(Create and publish|Publish changes)$/ }).click()
    await expect(page.getByRole('heading', { name: 'Review publication' })).toBeVisible()
  }
  const response = page.waitForResponse((res) =>
    res.request().method() === 'POST' && res.url().endsWith('/strings/editor-save'),
  )
  await page.getByRole('button', { name: publish ? 'Publish' : 'Save as draft', exact: true }).click()
  if ((await response).ok()) {
    await expect(page.getByRole('dialog', { name: /^(Add|Edit) string$/ })).toBeHidden()
  }
}

export async function togglePublishSwitch(page: Page, key: string, on: boolean) {
  const row = page.getByRole('row').filter({ hasText: key }).first()
  const switchEl = row.getByRole('switch', { name: on ? 'Draft' : 'Published' })
  await switchEl.click()
}

export async function expectPublishDialog(page: Page) {
  await expect(page.getByRole('heading', { name: 'Publish preview' })).toBeVisible()
}

export async function confirmPublish(page: Page) {
  const dialog = page.getByRole('dialog').filter({ hasText: 'Publish preview' })
  await dialog.getByRole('button', { name: 'Publish' }).click()
}

export async function cancelPublish(page: Page) {
  const dialog = page.getByRole('dialog').filter({ hasText: 'Publish preview' })
  await dialog.getByRole('button', { name: 'Cancel' }).click()
}
