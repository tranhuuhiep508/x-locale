import type { Config, ImportResult, PushOptions } from './types.js';
import type { UploadSelection } from './selection.js';
import { reviewBase } from './config.js';
import type { PushPlan } from './push-index.js';
import type { FileChange } from './pull.js';
import type { Difference, Kind, SourceChange } from './comparison.js';
import { line, result, success, verbose, outcome } from './output.js';

function section(title: string, items: string[], total = items.length, code = 0) {
  if (!total) return;
  line('\n' + title + ' (' + total + ')', code);
  const limit = verbose ? items.length : 40;
  for (const item of items.slice(0, limit)) line('  ' + item);
  if (total > Math.min(limit, items.length))
    line('  … and ' + (total - Math.min(limit, items.length)) + ' more');
}

export function pushReport(
  config: Config,
  plan: PushPlan,
  selection: UploadSelection,
  response: ImportResult | undefined,
  opts: PushOptions,
  start: number,
  ready: number,
) {
  const { lists, matched: unchanged } = selection;
  const sent = [...plan.changed];
  const creates = sent.filter((k) => plan.expected[k] === null);
  const updates = sent.filter((k) => plan.expected[k] !== null);
  if (response && !opts.dryRun) lists.uploaded = sent;
  const created = creates.length;
  const updated = updates.length;
  const orphans = lists.orphans.length;
  const base = reviewBase(config);
  const batch = String(response?.batch_id ?? '').trim();
  const review =
    !opts.dryRun && created + updated && batch && base
      ? base + '/projects/' + config.project + '/batches/' + batch
      : undefined;
  const summary = {
    sent: plan.count,
    created,
    updated,
    unchanged,
    orphans,
    skipped: lists.skipped.length,
    deferred: lists.deferred.length,
    blocked: lists.blocked.length,
    remote_only: lists.remote_only.length,
  };
  const changes = { created: creates, updated: updates, ...lists };
  const elapsed = performance.now() - ready;
  const details = { summary, changes, review, stage: 'draft' };
  if (result.command === 'push') Object.assign(result, details);
  else result.push = details;
  if (opts.dryRun) line('Push dry run · draft');
  if (!response) success('Nothing to push.');
  else {
    success(
      (opts.dryRun ? 'Would push ' : 'Pushed ') + (created + updated) + ' source change(s) · draft',
    );
    line('  + ' + created + ' Created', 32);
    line('  ~ ' + updated + ' Updated', 33);
    line('  = ' + unchanged + ' Unchanged');
    section('Created', changes.created, created, 32);
    section('Updated', changes.updated, updated, 33);
    if (!opts.dryRun && created + updated) line('Changes are saved as drafts.');
  }
  section('Skipped', lists.skipped);
  section('Deferred conflicts', lists.deferred);
  section('Blocked', lists.blocked);
  section('On x-locale, not in local files', lists.orphans);
  section('Removed locally, still on x-locale', lists.removed_locally);
  if (orphans) line('Push never deletes remote keys.');
  if (review) line('Review: ' + review, 36);
  if (verbose)
    line(
      'Total ' +
        Math.round(performance.now() - start) +
        ' ms · preparation ' +
        Math.round(ready - start) +
        ' ms · import ' +
        Math.round(elapsed) +
        ' ms' +
        (response && elapsed ? ' · ' + Math.round((plan.count * 1000) / elapsed) + ' keys/s' : ''),
    );
}

export function pullReport(config: Config, files: FileChange[], dryRun: boolean) {
  const baseTouched = files.some((f) => f.locale === config.base_language);
  const summary = {
    files: files.length,
    base_touched: baseTouched,
    at_risk: files.filter((f) => f.risks.length).length,
  };
  const changes = files.map((f) => ({
    ...f,
    changes: f.changes.map(({ key, kind, local, remote }) => ({
      key,
      kind,
      action: remote === undefined ? 'remove' : local === undefined ? 'create' : 'update',
      ...(dryRun && kind === 'conflict' ? { local, remote } : {}),
    })),
  }));
  if (result.command === 'pull') Object.assign(result, { summary, changes });
  else result.pull = { summary, changes, stage: config.stage };
  line(
    (dryRun ? 'Pull dry run' : 'Pull') +
      ' · ' +
      config.stage +
      ' · ' +
      files.length +
      ' files · source ' +
      (baseTouched ? 'included' : 'untouched'),
  );
  if (!files.length) return line('No locale files written.');
  for (const file of files) {
    if (file.action === 'rewrite' && !dryRun && !verbose) continue;
    line('  ' + file.action + ' ' + file.file);
    for (const risk of file.risks.slice(0, verbose ? undefined : 10)) line('    ! ' + risk, 33);
    const list = file.changes.map((d) => {
      const mark = d.remote === undefined ? '− ' : d.local === undefined ? '+ ' : '~ ';
      const detail =
        dryRun && d.kind === 'conflict'
          ? '\n    Local   ' +
            (JSON.stringify(d.local) ?? '(missing)') +
            '\n    Remote  ' +
            (JSON.stringify(d.remote) ?? '(missing)')
          : '';
      return mark + d.key + detail;
    });
    if (list.length) section('Keys', list);
  }
  if (files.every((f) => f.action === 'rewrite')) success('Local files match the export.');
}

type Group = Kind | SourceChange;
const labels: Record<Group, string> = {
  new: '↑ New source keys',
  local_changed: '↑ Local changes requiring approval',
  remote_changed: '↓ Remote changes preserved by push',
  unverified: '! Unverified differences',
  local_deleted: 'Removed locally, preserved on x-locale',
  pending_remove: 'Pending remove on x-locale',
  push: '↑ Ready to push',
  pull: '↓ Ready to pull',
  conflict: '! Conflicts',
  uncertain: '! Source or translation differs without history',
  local: '! Local edits or removals (not uploaded)',
  remote_deleted: 'Missing on draft (automatic recreation blocked)',
  pending: 'Pending remove on x-locale',
  tombstone: 'Removed on x-locale (tombstone)',
  unassigned: '_unassigned (CLI will not push)',
};

export function statusReport(
  config: Config,
  locales: string[],
  changes: Difference[],
  matched: number,
  diff: boolean,
) {
  const groups = new Map<Group, Difference[]>();
  const counts = new Map<Kind, number>();
  const size = (kind: Kind) => counts.get(kind) ?? 0;
  for (const d of changes) {
    const group = d.kind === 'conflict' ? d.kind : (d.classification ?? d.kind);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(d);
    counts.set(d.kind, size(d.kind) + 1);
  }
  const summary = {
    push: size('push'),
    pull: size('pull'),
    conflicts: size('conflict'),
    uncertain: size('uncertain'),
    local: size('local'),
    blocked: size('remote_deleted') + size('pending') + size('tombstone') + size('unassigned'),
    matched,
  };
  Object.assign(result, {
    locales,
    in_sync: !changes.length,
    summary,
    changes: diff
      ? changes
      : changes.map(({ key, locale, kind, classification }) => ({
          key,
          locale,
          kind,
          classification,
        })),
  });
  if (!changes.length) {
    success(config.project + ' is up to date.');
    line('  ' + matched + ' synchronized · ' + locales.join(', ') + ' · ' + config.stage);
    return;
  }
  line(
    config.project +
      ' · ' +
      config.layout +
      ' · ' +
      config.stage +
      ' · source ' +
      config.base_language +
      ' · checking ' +
      locales.join(', '),
  );
  for (const kind of Object.keys(labels) as Group[]) {
    const items = groups.get(kind) ?? [];
    const lines = items.map((d) => {
      const mark =
        d.local === undefined
          ? 'Missing locally'
          : d.remote === undefined
            ? 'Local only'
            : d.locale === config.base_language
              ? 'Source text differs'
              : 'Translation differs';
      let row = d.locale + '  ' + d.key + '  · ' + mark;
      if (diff) {
        if (d.previous !== undefined) row += '\n    Previous  ' + JSON.stringify(d.previous);
        row +=
          '\n    - Remote  ' +
          (JSON.stringify(d.remote) ?? '(missing)') +
          '\n    + Local   ' +
          (JSON.stringify(d.local) ?? '(missing)');
      }
      return row;
    });
    section(
      labels[kind],
      lines,
      items.length,
      kind === 'conflict' ? 31 : kind === 'push' || kind === 'new' ? 32 : 33,
    );
  }
  line('\n' + matched + ' synchronized');
  if (!diff) line('→ loc diff --stage ' + config.stage + ' --locales ' + locales.join(','), 36);
  if (
    config.stage === 'draft' &&
    changes.some(
      (d) =>
        d.locale === config.base_language &&
        !(config.layout === 'modular' && d.key.startsWith('_unassigned/')) &&
        d.local !== undefined &&
        ['push', 'conflict', 'uncertain'].includes(d.kind),
    )
  )
    line('→ loc push --dry-run', 36);
  if (changes.some((d) => d.kind !== 'push'))
    line('→ loc pull --dry-run --stage ' + config.stage + ' --locales ' + locales.join(','), 36);
  if (summary.blocked) line('Review deleted or unassigned strings in x-locale.');
  outcome(
    summary.conflicts || size('remote_deleted') || size('pending') || size('tombstone') ? 5 : 1,
  );
}
