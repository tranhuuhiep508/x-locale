import { isObject, type Config, type ImportResult, type Change, type Options } from './types.js';
import { compare } from './catalog.js';
import { reviewBase } from './config.js';
import type { PushPlan } from './push-index.js';
import type { FileChange } from './pull.js';
import { line, result, success, verbose } from './output.js';
import { display, sanitize } from './resolver.js';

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
  response: ImportResult | undefined,
  opts: Options,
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
  const unchanged = Math.max(0, plan.changed.size - created - updated);
  const base = reviewBase(config);
  const batch = String(response?.batch_id ?? '').trim();
  const review =
    !opts.dryRun && created + updated && batch && base
      ? base + '/projects/' + config.project + '/batches/' + batch
      : undefined;
  const summary = { sent: plan.changed.size, created, updated, unchanged, orphans };
  const changes = {
    created: keys('create'),
    updated: keys('update'),
    orphans: keys('orphan'),
    removed_locally: plan.removed,
  };
  const elapsed = performance.now() - ready;
  const details = { summary, changes, review, stage: 'draft' };
  Object.assign(result, details);
  if (opts.dryRun) line('Push dry run · draft');
  if (!response) success('Nothing to push.');
  else {
    success(
      (opts.dryRun ? 'Would push ' : 'Pushed ') + (created + updated) + ' source change(s) · draft',
    );
    line(
      '  Created ' +
        created +
        ' · Updated ' +
        updated +
        (unchanged ? ' · Unchanged ' + unchanged : ''),
    );
    if (verbose || opts.dryRun) section('Created', changes.created.map(sanitize), created, 32);
    if (verbose || opts.dryRun) section('Updated', changes.updated.map(sanitize), updated, 33);
    section('On x-locale, not in local files', changes.orphans.map(sanitize), orphans);
  }
  section('Removed locally, still on x-locale', plan.removed.map(sanitize));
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
        (response && elapsed
          ? ' · ' + Math.round((plan.changed.size * 1000) / elapsed) + ' keys/s'
          : ''),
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
  Object.assign(result, { summary, changes });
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
  if (files.every((f) => f.action === 'rewrite')) success('Local files match the export.');
  if (!dryRun && !verbose) return;
  for (const file of files) {
    line('  ' + file.action + ' ' + sanitize(file.file));
    for (const risk of file.risks.slice(0, verbose ? undefined : 10))
      line('    ! ' + sanitize(risk), 33);
    const list = file.changes.map((d) => {
      const mark = d.remote === undefined ? '− ' : d.local === undefined ? '+ ' : '~ ';
      const detail =
        dryRun && d.kind === 'conflict'
          ? '\n    Local   ' + display(d.local) + '\n    Remote  ' + display(d.remote)
          : '';
      return mark + sanitize(d.key) + detail;
    });
    if (list.length) section('Keys', list);
  }
}
