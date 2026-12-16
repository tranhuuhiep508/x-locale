import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StringEntry } from '@/lib/api/types'
import { buildPublishPreview } from './publish-preview'
import { PublishPreviewDialog } from './PublishPreviewDialog'
import { TranslatePublishReview } from './TranslatePublishReview'

function makeDraft(index: number): StringEntry {
  return {
    id: `id-${index}`,
    key: `key.${String(index).padStart(4, '0')}`,
    source_text: `Source ${index}`,
    description: null,
    status: 'draft',
    state: 'draft',
    pending_delete: false,
    deleted_at: null,
    has_unpublished_changes: false,
    published_at: null,
    published_key: null,
    published_source_text: null,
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
    translations: [],
  }
}

describe('PublishPreviewDialog', () => {
  afterEach(() => cleanup())

  it('shows the original whitespace on both sides of a change', () => {
    const entry: StringEntry = {
      ...makeDraft(1),
      status: 'public',
      state: 'changed',
      has_unpublished_changes: true,
      published_key: 'key.0001',
      published_source_text: 'Text',
      source_text: ' Text ',
    }
    render(
      <PublishPreviewDialog
        open preview={buildPublishPreview([entry])} onClose={vi.fn()} onConfirm={vi.fn()}
      />,
    )
    expect(screen.getAllByText('Text').map((node) => node.textContent)).toEqual(['Text', ' Text '])
  })

  it('paginates client-side previews to 50 rows per page', () => {
    const entries = Array.from({ length: 120 }, (_, i) => makeDraft(i))
    const preview = buildPublishPreview(entries)

    render(
      <PublishPreviewDialog
        open
        preview={preview}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />
    )

    const dialog = screen.getByRole('dialog', { name: 'Publish preview' })
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(50)
    expect(within(dialog).getByText('Source 0')).toBeDefined()
    expect(within(dialog).queryByText('Source 50')).toBeNull()
    expect(within(dialog).getByText('1–50 of 120')).toBeDefined()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Next page' }))
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(50)
    expect(within(dialog).getByText('Source 50')).toBeDefined()
    expect(within(dialog).queryByText('Source 0')).toBeNull()
  })

  it('resets client-side page to 1 when preview changes', () => {
    const entriesA = Array.from({ length: 70 }, (_, i) => makeDraft(i))
    const entriesB = Array.from({ length: 70 }, (_, i) => makeDraft(100 + i))

    const { rerender } = render(
      <PublishPreviewDialog
        open
        preview={buildPublishPreview(entriesA)}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />
    )
    const dialog = screen.getByRole('dialog', { name: 'Publish preview' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Next page' }))
    expect(within(dialog).getByText('Source 50')).toBeDefined()

    rerender(
      <PublishPreviewDialog
        open
        preview={buildPublishPreview(entriesB)}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />
    )
    expect(within(dialog).getByText('Source 100')).toBeDefined()
    expect(within(dialog).getByText('1–50 of 70')).toBeDefined()
  })

  it('keeps TranslatePublishReview on page 2 across parent re-renders with the same entries', () => {
    const entries = Array.from({ length: 70 }, (_, i) => makeDraft(i))
    const { rerender } = render(<TranslatePublishReview entries={entries} loading={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(screen.getByText('Source 50')).toBeDefined()

    rerender(<TranslatePublishReview entries={entries} loading />)
    rerender(<TranslatePublishReview entries={entries} loading={false} />)
    expect(screen.getByText('Source 50')).toBeDefined()
    expect(screen.getByText('51–70 of 70')).toBeDefined()
  })

  it('enables Publish from full counts even when current server page only shows noop rows', () => {
    const noopEntry: StringEntry = {
      ...makeDraft(1),
      status: 'public',
      state: 'published',
      published_key: 'key.0001',
      published_source_text: 'Source 1',
      published_at: '2026-01-01T00:00:00Z',
    }
    const preview = buildPublishPreview([noopEntry])
    const onKindChange = vi.fn()
    const onPageChange = vi.fn()

    render(
      <PublishPreviewDialog
        open
        preview={preview}
        counts={{ new: 10, update: 5, removal: 0, noop: 45 }}
        total={60}
        page={1}
        pageSize={50}
        activeKind={null}
        onKindChange={onKindChange}
        onPageChange={onPageChange}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />
    )

    const dialog = screen.getByRole('dialog', { name: 'Publish preview' })
    expect((within(dialog).getByRole('button', { name: 'Publish' }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: /Content updates \(5\)/ }))
    expect(onKindChange).toHaveBeenCalledWith('update')
  })

  it('allows Cancel during initial loading while keeping Publish disabled', () => {
    const onClose = vi.fn()
    render(
      <PublishPreviewDialog
        open
        loading
        preview={null}
        onClose={onClose}
        onConfirm={vi.fn()}
      />
    )
    const dialog = screen.getByRole('dialog', { name: 'Publish preview' })
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' }) as HTMLButtonElement
    const publish = within(dialog).getByRole('button', { name: 'Publish' }) as HTMLButtonElement
    expect(cancel.disabled).toBe(false)
    expect(publish.disabled).toBe(true)
    fireEvent.click(cancel)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps the All section filter visible when activeKind is set even if totalAll shrinks below pageSize', () => {
    const onKindChange = vi.fn()
    render(
      <PublishPreviewDialog
        open
        preview={buildPublishPreview([])}
        counts={{ new: 40, update: 0, removal: 0, noop: 0 }}
        total={0}
        page={1}
        pageSize={50}
        activeKind="noop"
        onKindChange={onKindChange}
        onPageChange={vi.fn()}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />
    )
    const dialog = screen.getByRole('dialog', { name: 'Publish preview' })
    fireEvent.click(within(dialog).getByRole('button', { name: /All \(40\)/ }))
    expect(onKindChange).toHaveBeenCalledWith(null)
  })
})
