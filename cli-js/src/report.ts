import { isObject, type Config, type ImportResult, type Change, type PushOptions } from './types.js';
import { compare } from './catalog.js';
import { reviewBase } from './config.js';
import type { PushPlan } from './push-index.js';
import type { FileChange } from './pull.js';
import type { Difference, Kind } from './comparison.js';
import { line, result, success, verbose, outcome } from './output.js';

function section(title: string, items: string[], total = items.length, code = 0) {
  if (!total) return;
  line('\n' + title + ' (' + total + ')', code);
  const limit = verbose ? items.length : 40;
  for (const item of items.slice(0, limit)) line('  ' + item);
  if (total > Math.min(limit, items.length))
    line('  … and ' + (total - Math.min(limit, items.length)) + ' more');
}

export function uploadReview(
  risks: Difference[],
  expected: Record<string, string | null>,
  total: number,
) {
  result.overwrites = risks;
  const creates = Object.values(expected).filter((hash) => hash === null).length;
  const updates = risks.filter((d) => d.remote !== undefined).length;
  const conflicts = risks.filter((d) => d.kind === 'conflict').length;
  const lines = [
    'Draft upload · ' +
      creates +
      ' new · ' +
      updates +
      ' to overwrite · ' +
      (total - creates - updates) +
      ' skipped or identical',
  ];
  if (conflicts) lines.push('Conflicts requiring review · ' + conflicts);
  for (const d of risks) {
    const label =
      d.kind === 'conflict' ? 'Conflict' : d.remote === undefined ? 'Recreate' : 'Overwrite';
    lines.push('  ' + label + ' ' + JSON.stringify(d.key));
    if (d.previous !== undefined) lines.push('    Previous  ' + JSON.stringify(d.previous));
    lines.push('    Remote    ' + (JSON.stringify(d.remote) ?? '(missing)'));
    lines.push('    Local     ' + JSON.stringify(d.local));
  }
  return lines.join('\n');
}

export function pushReport(
  config: Config,
  plan: PushPlan,
  response: ImportResult | undefined,
  opts: PushOptions,
  start: number,
  ready: number,
) {
  const diff = response?.diff ?? {};
  const keys = (field: Change) =>
    (diff[field] ?? [])
      .map((v) => (isObject(v) ? v.key : v))
      .filter((key): key is string => typeof key === 'string')
      .sort(compare);
  const created = diff.create_count ?? diff.create?.length ?? response?.created ?? 0;
  const updated = diff.update_count ?? diff.update?.length ?? response?.updated ?? 0;
  const orphans = diff.orphan_count ?? diff.orphan?.length ?? 0;
  const unchanged = Math.max(0, plan.count - created - updated);
  const base = reviewBase(config);
  const batch = String(response?.batch_id ?? '').trim();
  const review =
    !opts.dryRun && created + updated && batch && base
      ? base + '/projects/' + config.project + '/batches/' + batch
      : undefined;
  const summary = { sent: plan.count, created, updated, unchanged, orphans };
  const changes = {
    created: keys('create'),
    updated: keys('update'),
    orphans: keys('orphan'),
    removed_locally: plan.removed,
  };
  const elapsed = performance.now() - ready;
  const details = { summary, changes, review, stage: 'draft' };
  if (result.command === 'push') Object.assign(result, details);
  else result.push = details;
  if (opts.dryRun) line('Push dry run · draft');
  if (!response) success('Nothing to push. Local source matches the push index.');
  else {
    success(
      (opts.dryRun ? 'Would push ' : 'Pushed ') + (created + updated) + ' source change(s) · draft',
    );
    line('  + ' + created + ' Created', 32);
    line('  ~ ' + updated + ' Updated', 33);
    line('  = ' + unchanged + ' Unchanged');
    section('Created', changes.created, created, 32);
    section('Updated', changes.updated, updated, 33);
    section('On x-locale, not in local files', changes.orphans, orphans);
    if (!opts.dryRun && created + updated) line('Changes are saved as drafts.');
  }
  section('Removed locally, still on x-locale', plan.removed);
  if (orphans || plan.removed.length) line('Push never deletes remote keys.');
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

const labels: Record<Kind, string> = {
  push: '↑ Ready to push',
  pull: '↓ Ready to pull',
  conflict: '! Conflicts',
  uncertain: '! Source or translation differs without history',
  local: '! Local edits or removals (not uploaded)',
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
  const groups = new Map<Kind, Difference[]>();
  for (const d of changes) {
    if (!groups.has(d.kind)) groups.set(d.kind, []);
    groups.get(d.kind)!.push(d);
  }
  const size = (kind: Kind) => groups.get(kind)?.length ?? 0;
  const summary = {
    push: size('push'),
    pull: size('pull'),
    conflicts: size('conflict'),
    uncertain: size('uncertain'),
    local: size('local'),
    blocked: size('pending') + size('tombstone') + size('unassigned'),
    matched,
  };
  Object.assign(result, {
    locales,
    in_sync: !changes.length,
    summary,
    changes: diff ? changes : changes.map(({ key, locale, kind }) => ({ key, locale, kind })),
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
  for (const kind of Object.keys(labels) as Kind[]) {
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
    section(labels[kind], lines, items.length, kind === 'conflict' ? 31 : kind === 'push' ? 32 : 33);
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
  outcome(summary.conflicts || size('pending') || size('tombstone') ? 5 : 1);
}
