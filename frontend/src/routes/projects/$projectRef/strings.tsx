import { createFileRoute, ErrorComponent, Link, SearchParamError } from '@tanstack/react-router'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { StringsPage } from '@/features/strings/StringsPage'
import { stringsSearchSchema, type StringsSearch } from '@/lib/schemas'

// The router merges validation results into the original URL. Clear old keys
// only after successful validation so an invalid bookmark cannot become All.
const clearedLegacyFilters = {
  status: undefined,
  deleted: undefined,
  pending_delete: undefined,
  never_published: undefined,
  has_unpublished_changes: undefined,
}

export const Route = createFileRoute('/projects/$projectRef/strings')({
  validateSearch: (s: Record<string, unknown>): StringsSearch => ({
    ...clearedLegacyFilters,
    ...stringsSearchSchema.parse(s),
  }),
  errorComponent: ({ error }) => error instanceof SearchParamError ? (
    <EmptyState
      title="Invalid string filters"
      description="This link contains invalid or conflicting filters. Clear them to view all live strings."
      action={
        <Button asChild>
          <Link to="." search={{}} replace>Clear filters</Link>
        </Button>
      }
    />
  ) : <ErrorComponent error={error} />,
  // Pending mutation callbacks must retain the project that submitted the write.
  remountDeps: ({ params }) => params.projectRef,
  component: StringsPage,
})
