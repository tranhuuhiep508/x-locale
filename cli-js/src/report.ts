import { isObject, type Config, type ImportResult, type Change, type Options } from './types.js';
import { compare } from './catalog.js';
import { reviewBase } from './config.js';
import type { FileChange } from './pull.js';
import { display, line, result, sanitize, success, verbose, warn } from './output.js';

export interface OverwriteItem {
  key: string;
  local: string;
  remote: string;
}

export interface PushSummary {
  mode: 'create' | 'overwrite';
  sent: number;
  toCreate: string[];
  toUpdate: OverwriteItem[];
  skippedExisting: number;
  unchanged: number;
  skippedPending: string[];
  skippedTombstones: string[];
  skippedPublished: string[];
  orphans: string[];
}

function section(title: string, items: string[], total = items.length, code = 0) {
  if (!total) return;
  line('\n' + title + ' (' + total + ')', code);
  const limit = verbose ? items.length : 40;
  for (const item of items.slice(0, limit)) line('  ' + item);
  if (total > Math.min(limit, items.length))
    line('  … and ' + (total - Math.min(limit, items.length)) + ' more');
}

function formatKeyList(keys: string[]) {
  const limit = verbose ? keys.length : 20;
  const shown = keys.slice(0, limit).map(sanitize).join(', ');
  return keys.length > limit ? shown + ' … and ' + (keys.length - limit) + ' more' : shown;
}

export function warnSkippedKeys(plan: PushSummary) {
  if (plan.skippedPending.length) {
    warn(
      'Skipped ' +
        plan.skippedPending.length +
        ' key(s) queued for deletion on x-locale (restore on dashboard or remove locally): ' +
        formatKeyList(plan.skippedPending),
    );
  }
  if (plan.skippedTombstones.length) {
    warn(
      'Skipped ' +
        plan.skippedTombstones.length +
        ' key(s) removed on x-locale (restore on dashboard or remove locally): ' +
        formatKeyList(plan.skippedTombstones),
    );
  }
  if (plan.skippedPublished.length) {
    warn(
      'Skipped ' +
        plan.skippedPublished.length +
        ' published-only key(s) missing from the draft: ' +
        formatKeyList(plan.skippedPublished),
    );
  }
}

export function pushReport(
  config: Config,
  plan: PushSummary,
  response: ImportResult | undefined,
  opts: Options,
  start: number,
  ready: number,
  createOnly = plan.mode === 'create',
) {
  const diff = response?.diff ?? {};
  const keys = (field: Change) =>
    (diff[field] ?? [])
      .map((v) => (isObject(v) ? v.key : v))
      .filter((key): key is string => typeof key === 'string')
      .sort(compare);
  const created = diff.create_count ?? diff.create?.length ?? response?.created ?? 0;
  const updated = diff.update_count ?? diff.update?.length ?? response?.updated ?? 0;
  const concurrentSkipped = createOnly && response ? Math.max(0, plan.sent - created) : 0;
  const skippedExisting = plan.skippedExisting + concurrentSkipped;
  const unchanged =
    plan.mode === 'overwrite'
      ? plan.unchanged + (!createOnly && response ? Math.max(0, plan.sent - created - updated) : 0)
      : 0;
  const orphans = plan.orphans.length;
  const base = reviewBase(config);
  const batch = String(response?.batch_id ?? '').trim();
  const review =
    !opts.dryRun && created + updated && batch && base
      ? base + '/projects/' + config.project + '/batches/' + batch
      : undefined;
  const summary = {
    sent: plan.sent,
    created,
    updated,
    skipped_existing: skippedExisting,
    unchanged,
    skipped_deleted: plan.skippedPending.length + plan.skippedTombstones.length,
    skipped_published: plan.skippedPublished.length,
    orphans,
  };
  const changes = {
    created: keys('create'),
    updated: keys('update'),
    orphans: plan.orphans,
    skipped_pending: plan.skippedPending,
    skipped_tombstones: plan.skippedTombstones,
    skipped_published: plan.skippedPublished,
  };
  const elapsed = performance.now() - ready;
  Object.assign(result, { mode: plan.mode, summary, changes, review, stage: 'draft' });
  if (opts.dryRun)
    line('Push dry run · draft' + (plan.mode === 'overwrite' ? ' · overwrite' : ''));
  if (!response || !(created + updated)) {
    success('Nothing to push.');
    if (skippedExisting)
      line(
        '  Skipped ' +
          skippedExisting +
          ' existing key(s). Edit existing strings in the dashboard or pass --overwrite.',
      );
    else if (plan.mode === 'overwrite' && unchanged)
      line('  Unchanged ' + unchanged + ' existing key(s).');
  } else {
    success(
      (opts.dryRun ? 'Would push ' : 'Pushed ') +
        (created + updated) +
        (plan.mode === 'create' ? ' new source string(s) · draft' : ' source change(s) · draft'),
    );
    if (plan.mode === 'create') {
      line(
        '  Created ' +
          created +
          (skippedExisting ? ' · Skipped ' + skippedExisting + ' existing' : ''),
      );
      if (skippedExisting)
        line('Existing keys are not overwritten by default. Edit in the dashboard or pass --overwrite.');
    } else {
      line(
        '  Created ' +
          created +
          ' · Updated ' +
          updated +
          (unchanged ? ' · Unchanged ' + unchanged : '') +
          (skippedExisting ? ' · Skipped ' + skippedExisting + ' existing' : ''),
      );
    }
    if (verbose || opts.dryRun) section('Created', changes.created.map(sanitize), created, 32);
    if (opts.dryRun && plan.toUpdate.length) {
      section(
        'Updated',
        plan.toUpdate.map(
          (item) =>
            sanitize(item.key) +
            '\n    Remote  ' +
            display(item.remote) +
            '\n    Local   ' +
            display(item.local),
        ),
        plan.toUpdate.length,
        33,
      );
    } else if (verbose) {
      section('Updated', changes.updated.map(sanitize), updated, 33);
    }
  }
  section('On x-locale, not in local files', plan.orphans.map(sanitize), orphans);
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
        (response && elapsed
          ? ' · ' + Math.round((plan.sent * 1000) / elapsed) + ' keys/s'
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
    changes: f.changes.map(({ key, action, local, remote }) => ({
      key,
      action,
      ...(dryRun && action === 'update' ? { local, remote } : {}),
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
      const mark = d.action === 'remove' ? '− ' : d.action === 'create' ? '+ ' : '~ ';
      const detail =
        dryRun && d.action === 'update'
          ? '\n    Local   ' + display(d.local) + '\n    Remote  ' + display(d.remote)
          : '';
      return mark + sanitize(d.key) + detail;
    });
    if (list.length) section('Keys', list);
  }
}
