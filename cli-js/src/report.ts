import {
  isObject,
  type Config,
  type SyncState,
  type Values,
  type ImportResult,
  type Change,
} from './types.js';
import type { PushPlan } from './push-index.js';
import type { PullReport } from './pull.js';
import path from 'node:path';
import { compare } from './catalog.js';
import { reviewBase } from './config.js';

function section(title: string, items: string[], hint = '', total = items.length, limit = 100) {
  if (!total && !items.length) return;
  console.log('\n' + title + ' (' + total + ')');
  if (hint) console.log(hint);
  for (const line of items.slice(0, limit)) console.log('    ' + line);
  const remaining = total - Math.min(limit, items.length);
  if (remaining > 0) console.log('    … and ' + remaining + ' more');
}

function duration(ms: number) {
  return ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(2) + ' s';
}

interface PushDetails {
  full: boolean;
  dryRun: boolean;
  start: number;
  ready: number;
  modules: number;
}

export function pushReport(
  config: Config,
  plan: PushPlan,
  result: ImportResult | undefined,
  { full, dryRun, start, ready, modules }: PushDetails,
) {
  const end = performance.now();
  const source =
    config.layout === 'flat'
      ? path.join(config.output_dir, config.base_language + '.json')
      : modules + ' modules · ' + config.base_language;
  console.log(
    'Push  ' + [dryRun && 'dry run', full && 'full', config.layout, source].filter(Boolean).join(' · '),
  );
  console.log('  Keys to send (local)  ' + plan.count);
  const diff = result?.diff ?? {};
  const keys = (field: Change) =>
    (diff[field] ?? [])
      .map((v) => (isObject(v) ? v.key : v))
      .filter((key) => typeof key === 'string')
      .sort(compare);
  const created = diff.create_count ?? diff.create?.length ?? result?.created ?? 0;
  const updated = diff.update_count ?? diff.update?.length ?? result?.updated ?? 0;
  const orphans = diff.orphan_count ?? diff.orphan?.length ?? 0;
  console.log(
    '  Created  ' +
      created +
      '\n  Updated  ' +
      updated +
      '\n  Unchanged  ' +
      Math.max(0, plan.count - created - updated),
  );
  section('Created', keys('create'), 'New strings on x-locale.', created);
  section('Updated', keys('update'), 'Base-language text changed on x-locale.', updated);
  section(
    'On x-locale, not in local files',
    keys('orphan'),
    'Run `loc pull` to add them locally. Push never deletes remote keys.',
    orphans,
  );
  section('Removed locally, still on x-locale', plan.removed, 'Push does not delete remote keys.');
  if (!result)
    console.log('Nothing to push. Local base files match the last successful push or draft pull.');
  else if (dryRun) console.log('Dry run — no changes were saved.');
  else if (!created && !updated && !orphans)
    console.log('Server import completed with no creates or updates.');
  const elapsed = result ? end - ready : 0;
  const rate =
    plan.count && elapsed
      ? ' · ' + Math.round((plan.count * 1000) / elapsed).toLocaleString('en-US') + ' keys/s (request)'
      : '';
  console.log(
    'total ' +
      duration(end - start) +
      ' · import ' +
      duration(elapsed) +
      ' · read files ' +
      duration(ready - start) +
      rate,
  );
  const base = reviewBase(config);
  const batch = String(result?.batch_id ?? '').trim();
  if (!dryRun && created + updated > 0 && batch && base) {
    console.log('Review: ' + base + '/projects/' + config.project + '/batches/' + batch);
  }
}

type Changes = Map<string, string[]>;
export function pullReport(config: Config, plan: PullReport, state: SyncState) {
  const { writes, deleted } = plan;
  if (!writes.length && !deleted.length) return console.log('No locale files written.');
  const created = new Map<string, string[]>(),
    updated = new Map<string, string[]>(),
    removed = new Map<string, string[]>();
  for (const { slug, locale, before, strings } of [...writes, ...deleted]) {
    function add(group: Changes, key: string) {
      const id = slug ? slug + '/' + key : key;
      const locales = group.get(id) ?? [];
      locales.push(locale);
      group.set(id, locales);
    }
    for (const [key, text] of Object.entries(strings)) {
      if (!Object.hasOwn(before, key)) add(created, key);
      else if (before[key] !== text) add(updated, key);
    }
    for (const key of Object.keys(before)) if (!Object.hasOwn(strings, key)) add(removed, key);
  }
  const pending = new Set(state.pending_remove),
    tombstones = new Set(state.tombstones);
  function reason(key: string) {
    if (pending.has(key)) return 'pending remove on x-locale';
    if (tombstones.has(key)) return 'tombstone on x-locale';
    return key.startsWith('_unassigned/')
      ? '_unassigned (CLI will not push)'
      : 'local only — not on x-locale';
  }
  const lines = (group: Changes) =>
    [...group.keys()]
      .sort(compare)
      .map(
        (key) => key + '  ' + group.get(key)!.join(', ') + (group === removed ? ' · ' + reason(key) : ''),
      );
  console.log('Pull  ' + config.layout + ' · ' + config.stage + ' · ' + writes.length + ' files');
  console.log(
    '  Created  ' +
      created.size +
      '\n  Updated  ' +
      updated.size +
      '\n  Removed  ' +
      removed.size +
      '\n  Files  ' +
      writes.length,
  );
  section('Created', lines(created));
  section('Updated', lines(updated));
  section('Removed from local files', lines(removed));
  section(
    'Files removed',
    deleted.map((item) => path.relative(plan.root, item.file)),
  );
  if (!created.size && !updated.size && !removed.size && !deleted.length)
    console.log('Local files match the export.');
  console.log(
    'Rewrote ' +
      writes.length +
      ' files in ' +
      plan.root +
      (deleted.length ? ' · removed ' + deleted.length + ' file(s)' : '') +
      (plan.modular && config.manifest ? ' · manifest manifest.json' : ''),
  );
}

export function statusReport(
  config: Config,
  local: Values,
  remote: Values,
  state: SyncState,
  sync: boolean,
) {
  const pending = new Set(state.pending_remove),
    tombstones = new Set(state.tombstones);
  const keys = [...local.keys()].sort(compare);
  const extra = keys.filter((k) => !remote.has(k) && !pending.has(k) && !tombstones.has(k));
  const issues: [string, string[], string][] = [
    [
      'Missing locally',
      [...remote.keys()].filter((k) => !local.has(k)).sort(compare),
      'Run `loc pull` to add them.',
    ],
    [
      'Local only (not on x-locale)',
      extra.filter((k) => !k.startsWith('_unassigned/')),
      'Run `loc push` to add them to x-locale.',
    ],
    [
      'Pending remove on x-locale',
      keys.filter((k) => pending.has(k)),
      'Restore or publish the delete in x-locale, or remove the key locally.',
    ],
    [
      'Removed on x-locale (tombstone)',
      keys.filter((k) => tombstones.has(k)),
      'Restore the string in x-locale, or remove the key locally.',
    ],
    [
      'Source text differs',
      keys.filter((k) => remote.has(k) && local.get(k) !== remote.get(k)),
      'Run `loc push` to send local text, or `loc pull` to take x-locale.',
    ],
    [
      '_unassigned (CLI will not push)',
      extra.filter((k) => k.startsWith('_unassigned/')),
      'Assign a module in x-locale, or import with unassigned.',
    ],
  ];
  const count = issues.reduce((n, [, items]) => n + items.length, 0);
  if (sync) {
    console.log('Sync summary');
    console.log(
      count
        ? count + (count === 1 ? ' issue' : ' issues') + ' remain after push + pull'
        : "Local files match this stage's export.",
    );
  } else {
    console.log(
      'x-locale Status  project=' +
        config.project +
        '  layout=' +
        config.layout +
        '  stage=' +
        config.stage,
    );
    console.log('Keys in export (base)  ' + remote.size + '\nLocal keys (base)  ' + local.size);
    if (config.stage === 'draft') console.log('Draft export omits keys pending remove and tombstones.');
  }
  for (const [title, items, hint] of issues) section(title, items, hint, items.length, 20);
  if (sync && count) console.log('Full breakdown: loc status');
  return count;
}
