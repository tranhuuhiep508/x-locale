import { inventory } from './downloads.js';
import { digest } from './workspace.js';
import {
  isObject,
  type Config,
  type Options,
  type Snapshot,
  type ImportPayload,
  type ImportResult,
  type SyncState,
  type Values,
  type Catalog,
  type Strings,
} from './types.js';
import { compare, flatten, localCatalog, remoteCatalog } from './catalog.js';
import { projectRequest, waitForJob } from './client.js';
import { validateState, validateExport, validateResult, partitionDeleted } from './validation.js';
import { planPull, applyPull, preview, fingerprints, checkUnchanged } from './pull.js';
import {
  pushReport,
  pullReport,
  warnSkippedKeys,
  type OverwriteItem,
  type PushSummary,
} from './report.js';
import { remember } from './comparison.js';
import { CliError, consent, display, line, progress, result, verbose } from './output.js';

async function syncState(config: Config, includeKeys = false) {
  const { layout, stage } = config;
  const query: Record<string, string | boolean> = { layout, stage };
  if (includeKeys) query.include_keys = true;
  const state = await projectRequest(config, 'sync-state', 'Sync-state fetch', query);
  validateState(config, state, stage, includeKeys);
  return state;
}

async function download(config: Config, state: SyncState, locale?: string): Promise<Snapshot> {
  const { layout, stage } = config;
  const data = await projectRequest(config, 'export', 'Export', {
    layout,
    stage,
    ...(locale ? { locale } : {}),
  });
  return { data: validateExport(config, data, state, locale), state };
}

function buildPayload(config: Config, modules: Catalog, keys: Set<string>): ImportPayload {
  const base_language = config.base_language;
  const selected = (slug: string, strings: Strings) =>
    Object.fromEntries(
      Object.entries(strings).filter(([key]) => keys.has(slug ? slug + '/' + key : key)),
    );
  if (config.layout === 'flat') return { base_language, strings: selected('', modules.get('')!) };
  const body: Record<string, Record<string, Strings>> = Object.create(null);
  for (const [slug, strings] of modules) {
    const values = selected(slug, strings);
    if (Object.keys(values).length) body[slug] = { [base_language]: values };
  }
  return { base_language, modules: body };
}

async function upload(
  config: Config,
  opts: Options,
  modules: Catalog,
  keys: Set<string>,
  createOnly: boolean,
): Promise<ImportResult | undefined> {
  if (!keys.size) return undefined;
  const dryRun = !!opts.dryRun;
  const query: Record<string, boolean> = { dry_run: dryRun, partial: true };
  if (createOnly) query.create_only = true;
  const indicator = progress(dryRun ? 'Checking upload' : 'Uploading changes');
  try {
    let data = await projectRequest(
      config,
      'strings/import',
      'Push',
      query,
      buildPayload(config, modules, keys),
    );
    if (
      isObject(data) &&
      typeof data.job_id === 'string' &&
      data.job_id &&
      !Object.hasOwn(data, 'created')
    )
      data = await waitForJob(config, data.job_id, indicator);
    validateResult(data, dryRun);
    return data;
  } finally {
    indicator.stop();
  }
}

export async function pull(config: Config, opts: Options) {
  const state = await syncState(config);
  const snapshot = await download(config, state);
  const plan = planPull(config, snapshot);
  const versions = opts.dryRun ? undefined : fingerprints(plan);
  const files = preview(config, snapshot, plan);
  result.locales = state.locales;
  line('Languages: ' + state.locales.join(', ') + ' · ' + config.output_dir);
  if (versions) {
    const risks = files.flatMap((file) => file.risks.map((reason) => file.file + ': ' + reason));
    if (risks.length) {
      result.risks = risks;
      await consent(
        'Pull would overwrite local data in entire files, including unsynced edits:\n' +
          risks.slice(0, 20).join('\n'),
        opts.force,
      );
    }
    const now = fingerprints(planPull(config, snapshot));
    if (versions.size !== now.size || [...versions.keys()].some((file) => !now.has(file)))
      throw new CliError(
        5,
        'Download paths changed since preview. Inspect the workspace and retry.',
      );
    checkUnchanged(versions, now);
    applyPull(config, plan);
    for (const code of state.locales)
      remember(config, code, flatten(remoteCatalog(config, snapshot.data, true, code)));
    for (const code of new Set(
      plan.prior.downloads.map((d) => d.locale).filter((c) => !state.locales.includes(c)),
    ))
      remember(config, code, new Map());
  }
  pullReport(config, files, !!opts.dryRun);
}

function overwritePrompt(toUpdate: OverwriteItem[], newCount: number) {
  const limit = verbose ? toUpdate.length : 20;
  const rows = toUpdate
    .slice(0, limit)
    .map(
      (item) =>
        '  ~ ' +
        display(item.key) +
        '\n      Remote  ' +
        display(item.remote) +
        '\n      Local   ' +
        display(item.local),
    );
  if (toUpdate.length > limit)
    rows.push(
      '  … and ' + (toUpdate.length - limit) + ' more (use --dry-run --verbose to inspect all)',
    );
  const header =
    'Overwrite ' +
    toUpdate.length +
    ' existing remote draft string(s)' +
    (newCount ? ' (' + newCount + ' new key(s) will also be created)' : '') +
    ':';
  return header + '\n' + rows.join('\n');
}

function createdKeysFrom(response: ImportResult, requested: Set<string>) {
  if (response.created === requested.size) return [...requested];
  const sample = response.diff?.create ?? [];
  if (response.created > sample.length) return [];
  return sample
    .map((v) => (isObject(v) ? v.key : v))
    .filter((key): key is string => typeof key === 'string' && requested.has(key));
}

export async function push(config: Config, opts: Options) {
  const start = performance.now();
  const modules = localCatalog(config);
  const local = flatten(modules);
  const base = config.base_language;
  const overwrite = !!opts.overwrite;
  const published = new Set(
    inventory(config).downloads.flatMap((entry) => entry.publishedKeys ?? []),
  );
  const state = await syncState(config, !overwrite);
  const deleted = partitionDeleted(config, state, local);
  const toCreate = new Set<string>();
  const toUpdate: OverwriteItem[] = [];
  const skippedPublished: string[] = [];
  let skippedExisting = 0;
  let unchanged = 0;
  let orphans: string[] = [];

  if (!overwrite) {
    const remoteKeys = new Set(state.keys!);
    for (const key of local.keys()) {
      if (deleted.skipped.has(key)) continue;
      if (remoteKeys.has(key)) skippedExisting++;
      else if (published.has(digest(key))) skippedPublished.push(key);
      else toCreate.add(key);
    }
    orphans = state
      .keys!.filter(
        (key) => !(config.layout === 'modular' && key.startsWith('_unassigned/')) && !local.has(key),
      )
      .sort(compare);
  } else {
    const snapshot = await download(config, state, base);
    const remote = flatten(remoteCatalog(config, snapshot.data, false));
    for (const [key, value] of local) {
      if (deleted.skipped.has(key)) continue;
      if (!remote.has(key)) {
        if (published.has(digest(key))) skippedPublished.push(key);
        else toCreate.add(key);
      } else if (remote.get(key) === value) {
        unchanged++;
      } else {
        toUpdate.push({ key, local: value, remote: remote.get(key)! });
      }
    }
    toUpdate.sort((a, b) => compare(a.key, b.key));
    orphans = [...remote.keys()].filter((key) => !local.has(key)).sort(compare);
  }

  skippedPublished.sort(compare);
  const sendKeys = new Set<string>([...toCreate, ...toUpdate.map((item) => item.key)]);
  const plan: PushSummary = {
    mode: overwrite ? 'overwrite' : 'create',
    sent: sendKeys.size,
    toCreate: [...toCreate].sort(compare),
    toUpdate,
    skippedExisting,
    unchanged,
    skippedPending: deleted.pending,
    skippedTombstones: deleted.tombstones,
    skippedPublished,
    orphans,
  };

  warnSkippedKeys(plan);
  if (toUpdate.length) {
    result.overwrites = toUpdate.map(({ key, local: l, remote: r }) => ({
      key,
      local: l,
      remote: r,
    }));
    if (!opts.dryRun) await consent(overwritePrompt(toUpdate, toCreate.size), opts.force);
  }

  const ready = performance.now();
  const response = await upload(config, opts, modules, sendKeys, !overwrite);
  pushReport(config, plan, response, opts, start, ready);
  if (opts.dryRun || !response || !sendKeys.size) return;

  const syncedKeys = overwrite ? [...sendKeys] : createdKeysFrom(response, toCreate);
  if (syncedKeys.length) {
    const uploaded: Values = new Map(syncedKeys.map((key) => [key, local.get(key)!]));
    remember(config, base, uploaded, true);
  }
}
