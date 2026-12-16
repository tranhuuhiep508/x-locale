import type { StringState } from '@/lib/api/types'

export const STRING_STATES = ['draft', 'published', 'changed', 'deleting', 'deleted'] as const

export const STATE_LABEL: Record<StringState, string> = {
  draft: 'Draft',
  published: 'Published',
  changed: 'Changed',
  deleting: 'Deleting',
  deleted: 'Deleted',
}

export function isPublishableState(state: StringState): boolean {
  return state === 'draft' || state === 'changed' || state === 'deleting'
}

export const NEEDS_PUBLISH_STATE = STRING_STATES.filter(isPublishableState).join(',')
export const NEEDS_PUBLISH_COUNT = { state: NEEDS_PUBLISH_STATE, page: 1, page_size: 1 }

export function selectedStates(state?: string): StringState[] {
  const selected = state?.split(',')
  return STRING_STATES.filter((value) => selected?.includes(value))
}
