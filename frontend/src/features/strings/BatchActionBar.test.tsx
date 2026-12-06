import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { BatchActionBar } from './BatchActionBar'
import { batchActionSelection } from './batch-selection'
import type { StringSelectionEntry } from '@/lib/api/types'

function entry(id: string, overrides: Partial<StringSelectionEntry> = {}): StringSelectionEntry {
  return {
    id, status: 'public', deleted: false, pending_delete: false,
    released: true, has_unpublished_changes: false, ...overrides,
  }
}

function props() {
  return {
    selectedCount: 3, visible: true, modules: [], tags: [],
    actions: batchActionSelection([
      entry('live'),
      entry('pending', { pending_delete: true, has_unpublished_changes: true }),
      entry('deleted', { deleted: true }),
    ]),
    onPublish: vi.fn(), onUnpublish: vi.fn(), onMove: vi.fn(), onAddTags: vi.fn(),
    onDelete: vi.fn(), onDiscardChanges: vi.fn(), onDiscardDelete: vi.fn(),
    onRestore: vi.fn(), onRestoreLastEdit: vi.fn(), onClear: vi.fn(),
  }
}

describe('BatchActionBar', () => {
  it('shows eligible counts with distinct descriptions for pending removals and deleted rows', () => {
    const callbacks = props()
    render(<BatchActionBar {...callbacks} />)
    const discard = screen.getByRole('button', { name: 'Discard delete' })
    expect(discard.textContent).toContain('1')
    expect(discard.getAttribute('aria-description')).toContain('1 of 3')
    expect(discard.getAttribute('aria-description')).toContain('Deleted strings stay deleted')
    fireEvent.click(discard)
    expect(callbacks.onDiscardDelete).toHaveBeenCalledOnce()
    const restore = screen.getByRole('button', { name: 'Restore' })
    expect(restore.textContent).toContain('1')
    expect(restore.getAttribute('aria-description')).toContain('Pending removals stay queued')
    const history = screen.getByRole('button', { name: 'Restore last edit' })
    expect(history.textContent).toContain('≤ 2')
    expect(history.getAttribute('aria-description')).toContain('Up to 2 of 3')
  })

  it('disables actions with no eligible strings', () => {
    const callbacks = props()
    render(<BatchActionBar {...callbacks} actions={batchActionSelection([
      entry('deleted', { deleted: true }),
    ])} selectedCount={1} />)
    for (const name of ['Publish', 'Unpublish', 'Delete']) {
      const button = screen.getByRole('button', { name })
      expect((button as HTMLButtonElement).disabled).toBe(true)
      fireEvent.click(button)
    }
    expect(callbacks.onPublish).not.toHaveBeenCalled()
    expect(callbacks.onUnpublish).not.toHaveBeenCalled()
    expect(callbacks.onDelete).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Restore' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('blocks actions while checking but lets users clear their selection', () => {
    const callbacks = props()
    render(<BatchActionBar {...callbacks} checking />)
    expect((screen.getByRole('button', { name: 'Discard delete' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('status').textContent).toContain('Checking selected strings across pages')
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(callbacks.onClear).toHaveBeenCalledOnce()
  })

  it('offers retry when selection lookup fails', () => {
    const retry = vi.fn()
    render(<BatchActionBar {...props()} selectionError onRetry={retry} />)
    expect((screen.getByRole('button', { name: 'Publish' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('status').textContent).toContain('Retry to enable actions')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledOnce()
  })
})
