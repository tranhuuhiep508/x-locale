import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState, type ComponentProps } from 'react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StringsSearch } from '@/lib/schemas'
import { StringsFilters } from './StringsFilters'

afterEach(cleanup)

function renderFilters(
  search: StringsSearch,
  tags: ComponentProps<typeof StringsFilters>['tags'] = [],
) {
  const onFilter = vi.fn()
  const onSearchInputChange = vi.fn()
  const onClear = vi.fn()
  render(
    <StringsFilters
      search={search}
      searchInput={search.q ?? ''}
      modules={[]}
      tags={tags}
      locales={['en', 'fr']}
      onFilter={onFilter}
      onSearchInputChange={onSearchInputChange}
      onClear={onClear}
    />
  )
  return { onFilter, onSearchInputChange, onClear }
}

function Catalog() {
  const [search, setSearch] = useState<StringsSearch>({})
  return (
    <StringsFilters
      search={search} searchInput="" modules={[]} tags={[]} locales={[]}
      onFilter={setSearch} onSearchInputChange={() => {}} onClear={() => {}}
    />
  )
}

describe('active string filter chips', () => {
  it('keeps the status menu open while combining states and clears the selection with All', async () => {
    const user = userEvent.setup()
    render(<Catalog />)
    const trigger = screen.getByRole('button', { name: 'Status' })
    await user.click(trigger)
    const menu = within(await screen.findByRole('menu'))
    expect(menu.getAllByRole('menuitemcheckbox').map((item) => item.textContent))
      .toEqual(['Draft', 'Published', 'Changed', 'Deleting', 'Deleted'])
    await user.click(menu.getByRole('menuitemcheckbox', { name: 'Deleted' }))
    await user.click(menu.getByRole('menuitemcheckbox', { name: 'Draft' }))
    expect(menu.getByRole('menuitemcheckbox', { name: 'Deleted', checked: true })).toBeTruthy()
    expect(trigger.textContent).toContain('2')
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Remove status filter' }).textContent).toContain('Draft, Deleted')
    await user.click(trigger)
    await user.click(screen.getByRole('menuitem', { name: 'All' }))
    expect(screen.queryByRole('button', { name: 'Remove status filter' })).toBeNull()
  })

  it('supports keyboard selection and returns to All when the last state is unchecked', async () => {
    const user = userEvent.setup()
    render(<Catalog />)
    const trigger = screen.getByRole('button', { name: 'Status' })
    trigger.focus()
    await user.keyboard('{Enter}')
    const menu = within(await screen.findByRole('menu'))
    await user.keyboard('{ArrowDown}[Space]')
    expect(menu.getByRole('menuitemcheckbox', { name: 'Draft', checked: true })).toBeTruthy()
    await user.keyboard('{ArrowDown}{Enter}')
    expect(menu.getByRole('menuitemcheckbox', { name: 'Published', checked: true })).toBeTruthy()
    await user.keyboard('{Enter}{ArrowUp}{Enter}{Escape}')
    expect(screen.queryByRole('button', { name: 'Remove status filter' })).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('removes one filter group while keeping the other criteria', () => {
    const { onFilter, onClear } = renderFilters({
      q: 'account',
      state: 'deleting',
      unassigned_module: true,
      complete_locale: 'en',
    })
    const chips = within(screen.getByRole('list', { name: 'Active filters' }))
    expect(chips.getAllByRole('button')).toHaveLength(4)
    fireEvent.click(chips.getByRole('button', { name: 'Remove status filter' }))
    expect(onFilter).toHaveBeenCalledWith({
      state: undefined,
    })
    expect(onClear).not.toHaveBeenCalled()
    fireEvent.click(chips.getByRole('button', { name: 'Remove module filter' }))
    expect(onFilter).toHaveBeenLastCalledWith({ module: undefined, unassigned_module: undefined })
  })

  it('clears the input and URL search together when removing the search chip', () => {
    const { onFilter, onSearchInputChange } = renderFilters({ q: 'account', missing_any: true })
    fireEvent.click(screen.getByRole('button', { name: 'Remove search filter' }))
    expect(onSearchInputChange).toHaveBeenCalledWith('')
    expect(onFilter).toHaveBeenCalledWith({ q: undefined })
  })

  it('clears every time parameter together without resetting other filters', () => {
    const { onFilter } = renderFilters({
      since: '2026-01-01',
      until: '2026-01-02',
      state: 'draft',
    })
    fireEvent.click(screen.getByRole('button', { name: 'Remove time filter' }))
    expect(onFilter).toHaveBeenCalledWith({
      period: undefined,
      since: undefined,
      until: undefined,
      updated_within_days: undefined,
    })
  })

  it('removes a batch filter and its label together', () => {
    const { onFilter } = renderFilters({ batch_id: 'batch-id', batch_kind: 'import', q: 'account' })
    fireEvent.click(screen.getByRole('button', { name: 'Clear batch filter' }))
    expect(onFilter).toHaveBeenCalledWith({ batch_id: undefined, batch_kind: undefined })
  })

  it('shows a bookmarked confidence threshold accurately and allows removing it', () => {
    const { onFilter } = renderFilters({ max_confidence: 74, missing_any: true })
    expect(screen.getByRole('combobox', { name: 'AI' }).textContent).toContain('≤ 74')
    fireEvent.click(screen.getByRole('button', { name: 'Remove confidence filter' }))
    expect(onFilter).toHaveBeenCalledWith({ max_confidence: undefined })
  })

  it('renders all filters in a single compact row directly accessible without extra clicks', () => {
    renderFilters({})
    expect(screen.getByRole('button', { name: 'Status' })).toBeDefined()
    expect(screen.getByRole('combobox', { name: 'Translation' })).toBeDefined()
    expect(screen.getByRole('combobox', { name: 'AI' })).toBeDefined()
    expect(screen.getByRole('textbox', { name: 'Search strings' })).toBeDefined()
  })

  it('displays active filter criteria directly in the compact triggers and active list', () => {
    renderFilters({ state: 'draft', max_confidence: 60 })
    expect(screen.getByRole('button', { name: 'Status' }).textContent).toContain('Draft')
    expect(screen.getByRole('combobox', { name: 'AI' }).textContent).toContain('≤ 60')
    const chips = within(screen.getByRole('list', { name: 'Active filters' }))
    expect(chips.getByRole('button', { name: 'Remove status filter' })).toBeDefined()
    expect(chips.getByRole('button', { name: 'Remove confidence filter' })).toBeDefined()
  })

  it('exposes searchable tag choices as ordinary buttons', async () => {
    renderFilters({}, [{ id: 'tag-1', name: 'Core', color: '#65707b', string_count: 1 }])
    fireEvent.click(screen.getByRole('button', { name: /^Tag$/ }))
    const choices = within(await screen.findByRole('list', { name: 'Tag options' }))
    expect(choices.getByRole('button', { name: 'Core' })).toBeDefined()
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('uses the first search match on Enter instead of the pinned selected tag', async () => {
    const tags = [
      { id: 'alpha', name: 'Alpha', color: '#65707b', string_count: 1 },
      { id: 'beta', name: 'Beta', color: '#65707b', string_count: 1 },
    ]
    const { onFilter } = renderFilters({ tag: 'alpha' }, tags)
    fireEvent.click(screen.getByRole('button', { name: /^Tag$/ }))
    const search = await screen.findByRole('textbox', { name: 'Search tags…' })
    fireEvent.change(search, { target: { value: 'Beta' } })
    const choices = within(screen.getByRole('list', { name: 'Tag options' }))
    expect(choices.getByRole('button', { name: 'Alpha' })).toBeDefined()
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onFilter).toHaveBeenCalledWith({ tag: 'beta', untagged: undefined })
  })

  it('counts only matching choices when the selected tag is pinned', async () => {
    const tags = [
      { id: 'other', name: 'Other', color: '#65707b', string_count: 1 },
      ...Array.from({ length: 81 }, (_, index) => ({
        id: `target-${index}`,
        name: `Target ${index + 1}`,
        color: '#65707b',
        string_count: 1,
      })),
    ]
    renderFilters({ tag: 'other' }, tags)
    fireEvent.click(screen.getByRole('button', { name: /^Tag$/ }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Search tags…' }), {
      target: { value: 'Target' },
    })

    expect(screen.getByText('Showing 80 of 81. Type to narrow.')).toBeDefined()
    const choices = within(screen.getByRole('list', { name: 'Tag options' }))
    expect(choices.getAllByRole('button')).toHaveLength(81)
    expect(choices.queryByRole('button', { name: 'Target 81' })).toBeNull()
  })
})
