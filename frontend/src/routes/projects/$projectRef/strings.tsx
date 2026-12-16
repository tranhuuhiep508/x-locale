import { createFileRoute, stripSearchParams } from '@tanstack/react-router'
import type { z } from 'zod'
import { StringsPage } from '@/features/strings/StringsPage'
import { stringsSearchSchema, type StringsSearch } from '@/lib/schemas'

type BookmarkSearch = StringsSearch & z.input<typeof stringsSearchSchema>

export const Route = createFileRoute('/projects/$projectRef/strings')({
  validateSearch: (s: Record<string, unknown>) => stringsSearchSchema.parse(s),
  // The router merges validated search into the raw URL. Drop converted bookmark flags.
  search: {
    middlewares: [
      stripSearchParams<BookmarkSearch>([
        'status', 'deleted', 'pending_delete', 'never_published', 'has_unpublished_changes',
      ]),
    ],
  },
  // Pending mutation callbacks must retain the project that submitted the write.
  remountDeps: ({ params }) => params.projectRef,
  component: StringsPage,
})
