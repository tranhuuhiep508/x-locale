import { useState } from 'react'
import { GitCompareArrows } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card'
import type { StringEntry, StringState } from '@/lib/api/types'
import { cn } from '@/lib/utils'
import { STATE_LABEL } from './lifecycle'

/** A retained snapshot is still available for comparison after unpublishing. */
export function isReleased(entry: StringEntry): boolean {
  return entry.published_key != null || Boolean(entry.published_at)
}

export function canDiscardWorkingCopy(entry: StringEntry): boolean {
  return (
    entry.state !== 'deleted' &&
    entry.has_unpublished_changes &&
    isReleased(entry)
  )
}

// Only blank translations are equivalent to missing values. Other whitespace is significant.
export function translationValue(value: string | null | undefined): string {
  return value && /[^\s\u0085]/u.test(value) ? value : ''
}

// Clearing stored whitespace is a working-copy edit even when it has no publication diff.
export function hasTranslationEdit(working: string, saved: string): boolean {
  return working === '' ? saved !== '' : translationValue(working) !== translationValue(saved)
}

export function differs(working: string, live: string | null | undefined): boolean {
  return (working ?? '') !== (live ?? '')
}

export function fieldChanged(
  working: string,
  live: string | null | undefined,
  released: boolean,
): boolean {
  return released && differs(working, live)
}

const STATE_VARIANT = {
  draft: 'secondary',
  published: 'soft',
  changed: 'public',
  deleting: 'destructive',
  deleted: 'outline',
} as const

export function ReleaseBadge({
  state,
  className,
}: {
  state: StringState
  className?: string
}) {
  return (
    <Badge
      variant={STATE_VARIANT[state]}
      className={cn(
        'eyebrow rounded-md px-1.5 py-0 text-3xs',
        state === 'changed' && 'border-public-foreground/25',
        state === 'deleted' && 'bg-muted text-muted-foreground',
        className,
      )}
    >
      {STATE_LABEL[state]}
    </Badge>
  )
}

export function releaseRowClassName(state: StringState): string | undefined {
  if (state === 'changed') {
    return 'string-row-edited [&>td:first-child]:shadow-[inset_3px_0_0_0_var(--color-public-foreground)]'
  }
  if (state === 'deleting') {
    return 'string-row-removing [&>td:first-child]:shadow-[inset_3px_0_0_0_var(--color-destructive)]'
  }
  if (state === 'deleted') {
    return 'string-row-deleted text-muted-foreground'
  }
  return undefined
}

export function displayText(value: string | null | undefined): string {
  return translationValue(value) || 'empty'
}

export function ChangedValueHint({
  published,
  working,
  mono = false,
  showWorking = true,
}: {
  published: string | null | undefined
  working: string
  mono?: boolean
  showWorking?: boolean
}) {
  const [open, setOpen] = useState(false)

  return (
    <HoverCard open={open} onOpenChange={setOpen} openDelay={80} closeDelay={120}>
      <HoverCardTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-expanded={open}
          className="h-5 w-5 shrink-0 rounded border border-public-foreground/25 bg-public/90 text-public-foreground hover:border-public-foreground/45 hover:bg-public hover:text-public-foreground"
          aria-label={showWorking ? 'Compare published and working values' : 'View published value'}
          onClick={(event) => {
            event.stopPropagation()
            setOpen((current) => !current)
          }}
        >
          <GitCompareArrows className="size-3" />
        </Button>
      </HoverCardTrigger>
      <HoverCardContent
        side="top"
        align="start"
        className="flex w-80 flex-col gap-2.5 p-3"
        onClick={(event) => event.stopPropagation()}
      >
        <p className="eyebrow text-3xs">
          {showWorking ? 'Published vs. working copy' : 'Published snapshot'}
        </p>
        <div className="flex flex-col gap-1 rounded-md border border-border/75 bg-muted/45 px-2.5 py-2">
          <p className="eyebrow text-3xs">
            Published
          </p>
          <p className={cn('text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground wrap-break-word', mono && 'font-mono text-2xs break-all')}>
            {displayText(published)}
          </p>
        </div>
        {showWorking ? (
          <div className="flex flex-col gap-1 rounded-md border border-public-foreground/25 bg-public/60 px-2.5 py-2">
            <p className="eyebrow text-3xs text-public-foreground">
              Working
            </p>
            <p className={cn('text-xs leading-relaxed whitespace-pre-wrap text-foreground wrap-break-word', mono && 'font-mono text-2xs break-all')}>
              {displayText(working)}
            </p>
          </div>
        ) : null}
      </HoverCardContent>
    </HoverCard>
  )
}

export function PublishedChangeHint({
  published,
  working,
  released,
  mono = false,
}: {
  published: string | null | undefined
  working: string
  released: boolean
  mono?: boolean
}) {
  if (!fieldChanged(working, published, released)) return null
  return (
    <ChangedValueHint
      published={published}
      working={working}
      mono={mono}
      showWorking={false}
    />
  )
}

export function WorkingCopyCell({
  working,
  published,
  released,
  emptyLabel = 'Missing',
  mono = false,
  lineClamp = 'line-clamp-2',
}: {
  working: string
  published: string | null | undefined
  released: boolean
  emptyLabel?: string
  mono?: boolean
  lineClamp?: string
}) {
  const workingText = working.trim()
  const changed = fieldChanged(working, published, released)

  return (
    <div className="flex items-start justify-between gap-1.5">
      {workingText ? (
        <p
          className={cn(
            'min-w-0 flex-1 text-sm leading-snug wrap-break-word group-data-[density=compact]/table:line-clamp-1 group-data-[density=compact]/table:text-xs',
            lineClamp,
            mono && 'font-mono text-xs break-all',
          )}
        >
          {working}
        </p>
      ) : (
        <span className="text-xs italic text-missing-foreground">{emptyLabel}</span>
      )}
      {changed ? <ChangedValueHint published={published} working={working} mono={mono} /> : null}
    </div>
  )
}
