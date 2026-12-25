import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { lstatSync, statSync } from 'node:fs';
import { fileId, inventory } from './downloads.js';
import { localeCode } from './config.js';
import { atomicWrite, resolveLinks } from './workspace.js';
import { display, resolveConflicts } from './resolver.js';
import {
  isObject,
  type Config,
  type Options,
  type Snapshot,
  type ImportResult,
  type SyncState,
  type Values,
  type Catalog,
  type Strings,
  message,
} from './types.js';
import {
  children,
  compare,
  localeJson,
  flatten,
  localCatalog,
  moduleSlug,
  remoteCatalog,
} from './catalog.js';
import { projectRequest, waitForJob } from './client.js';
import { validateState, validateExport, validateResult, rejectDeleted } from './validation.js';
import {
  preparePush,
  digest,
  payload,
  previous,
  markPending,
  clearRejected,
  afterPush,
  afterPull,
  type PushPlan,
} from './push-index.js';
import { planPull, applyPull, preview, fingerprints, checkUnchanged } from './pull.js';
import { pushReport, pullReport } from './report.js';
import { comparator, remember, type Difference } from './comparison.js';
import {
  CliError,
  consent,
  interactive,
  line,
  outcome,
  progress,
  result,
  success,
  warn,
} from './output.js';

async function syncState(config: Config) {
  const { layout, stage } = config;
  const state = await projectRequest(config, 'sync-state', 'Sync-state fetch', { layout, stage });
  validateState(config, state, stage);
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

async function upload(config: Config, opts: Options, modules: Catalog, plan: PushPlan) {
  const dryRun = !!opts.dryRun;
  let response: ImportResult | undefined;
  if (plan.changed.size || (!plan.partial && !plan.entries.size)) {
    const query: Record<string, boolean> = { dry_run: dryRun };
    if (plan.partial) query.partial = true;
    const created = !dryRun && markPending();
    const indicator = progress(dryRun ? 'Checking upload' : 'Uploading changes');
    try {
      let data = await projectRequest(
        config,
        'strings/import',
        'Push',
        query,
        payload(config, modules, plan),
      );
      if (
        isObject(data) &&
        typeof data.job_id === 'string' &&
        data.job_id &&
        !Object.hasOwn(data, 'created')
      )
        data = await waitForJob(config, data.job_id, indicator);
      validateResult(data, dryRun);
      response = data;
    } catch (error) {
      clearRejected(created, error);
      throw error;
    } finally {
      indicator.stop();
    }
  }
  return response;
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
    const track = plan.baseTouched && (config.stage === 'draft' || !!previous(config, false, true));
    if (track) markPending();
    applyPull(config, plan);
    if (track) afterPull(config, flatten(remoteCatalog(config, snapshot.data, false)));
    for (const code of state.locales)
      remember(config, code, flatten(remoteCatalog(config, snapshot.data, true, code)));
    for (const code of new Set(
      plan.prior.downloads.map((d) => d.locale).filter((c) => !state.locales.includes(c)),
    ))
      remember(config, code, new Map());
  }
  pullReport(config, files, !!opts.dryRun);
}

// Only the chosen source keys may change. Never follow a file or module
// symlink when patching a source file on behalf of a push.
function remoteEdits(config: Config, modules: Catalog, choices: Difference[]) {
  const patches = new Map<string, Strings>();
  for (const { key, remote } of choices) {
    const slash = config.layout === 'modular' ? key.indexOf('/') : -1;
    const slug = slash < 0 ? '' : key.slice(0, slash);
    const name = key.slice(slash + 1);
    const file = path.join(config.output_dir, slug, config.base_language + '.json');
    const strings = patches.get(file) ?? { ...modules.get(slug)! };
    if (remote === undefined) delete strings[name];
    else strings[name] = remote;
    patches.set(file, strings);
  }
  return patches;
}

function checkSource(config: Config, modules: Catalog, patches: Map<string, Strings>) {
  if (!isDeepStrictEqual(modules, localCatalog(config)))
    throw new CliError(5, 'Local source changed during review. Retry loc push.');
  if (!patches.size) return;
  const patched = new Set<string>();
  for (const file of patches.keys()) {
    if (resolveLinks(file) !== file || !lstatSync(file).isFile())
      throw new CliError(5, 'Cannot apply a remote choice through a linked source path: ' + file);
    patched.add(fileId(file)!);
  }
  // A target can point back at a regular source, even in a different module
  // with no source of its own. Check again after the upload before writing.
  const root = config.output_dir;
  const slugs =
    config.layout === 'flat'
      ? ['']
      : children(root).filter((slug) => moduleSlug(slug) || slug === '_unassigned');
  for (const slug of slugs) {
    const dir = path.join(root, slug);
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const name of children(dir)) {
      if (!name.endsWith('.json') || !localeCode(name.slice(0, -5))) continue;
      const file = path.join(dir, name);
      if (patches.has(file)) continue;
      const id = fileId(file);
      if (id && patched.has(id))
        throw new CliError(5, 'Another locale shares a source file selected for update: ' + file);
    }
  }
}

async function reviewUpload(
  config: Config,
  opts: Options,
  state: SyncState,
  local: Values,
  index: Values | null,
  plan: PushPlan,
  synced: Values,
) {
  const base = config.base_language;
  const snapshot = await download(config, state, base);
  const remote = flatten(remoteCatalog(config, snapshot.data, false));
  const check = comparator(config, state, base, index);
  // Text history is optional. A published-only key still needs a decision
  // when that cache is missing and we have no draft baseline.
  const published = new Set(
    index ? [] : inventory(config).downloads.flatMap((entry) => entry.publishedKeys ?? []),
  );
  const conflicts: Difference[] = [];
  let created = 0;
  for (const key of plan.changed) {
    const value = local.get(key)!;
    synced.set(key, value);
    const diff = check(key, value, remote.get(key));
    if (diff?.kind === 'push' && !remote.has(key) && published.has(digest(key)))
      diff.kind = 'uncertain';
    if (!diff) {
      // Refresh the baseline for independently converged text, but don't
      // send it or count it as an orphan in a first-time import.
      plan.changed.delete(key);
      plan.partial = true;
    } else if (diff.kind !== 'push') conflicts.push(diff);
    else if (!remote.has(key)) created++;
  }
  if (!conflicts.length) return;

  conflicts.sort((a, b) => compare(a.key, b.key));
  result.conflicts = conflicts;
  result.overwrites = conflicts.map(({ kind, key }) => ({ kind, key }));
  if (opts.dryRun || !interactive || opts.force) {
    if (opts.force && !opts.dryRun) return;
    for (const d of conflicts)
      line(
        'Conflict ' +
          display(d.key) +
          '\n  Local   ' +
          display(d.local) +
          '\n  Remote  ' +
          display(d.remote),
      );
    if (!opts.force) {
      const reason =
        'Conflicts or unverified draft values. Run loc push interactively or use --force to keep local text.';
      if (!opts.dryRun) throw new CliError(5, reason);
      warn(reason);
      outcome(5);
    }
    return;
  }

  const choices = await resolveConflicts(
    conflicts,
    created,
    plan.changed.size - conflicts.length - created,
  );
  // Choices are valid only for the drafts shown in this review.
  const latest = await syncState(config);
  rejectDeleted(config, latest, local);
  const fresh = await download(config, latest, base);
  const current = flatten(remoteCatalog(config, fresh.data, false));
  for (const key of synced.keys()) {
    if (current.get(key) !== remote.get(key))
      throw new CliError(5, 'Remote draft changed during review. Retry loc push.');
  }
  for (const { key, remote: value } of choices) {
    plan.changed.delete(key);
    plan.partial = true;
    if (value === undefined) {
      synced.delete(key);
      plan.entries.delete(key);
    } else {
      synced.set(key, value);
      plan.entries.set(key, digest(value));
    }
  }
  return choices;
}

export async function push(config: Config, opts: Options) {
  const start = performance.now();
  const modules = localCatalog(config);
  const local = flatten(modules);
  const state = await syncState(config);
  rejectDeleted(config, state, local);
  const index = previous(config, true);
  const plan = preparePush(local, index);
  const base = config.base_language;
  const synced: Values = new Map();
  const choices = plan.changed.size
    ? await reviewUpload(config, opts, state, local, index, plan, synced)
    : undefined;
  const patches = remoteEdits(config, modules, choices ?? []);
  if (choices) checkSource(config, modules, patches);
  const ready = performance.now();
  const response = await upload(config, opts, modules, plan);
  pushReport(config, plan, response, opts, start, ready);
  if (opts.dryRun || (!response && !synced.size && !patches.size)) return;
  const removedKeys = (choices ?? []).filter((d) => d.remote === undefined).map((d) => d.key);
  if (choices?.length) {
    try {
      checkSource(config, modules, patches);
      if (!response) markPending();
      for (const [file, strings] of patches) atomicWrite(file, localeJson(strings));
    } catch (error) {
      result.partial = true;
      throw new CliError(
        5,
        (response ? 'Upload succeeded. ' : '') +
          'Local resolution incomplete. Inspect files and retry loc push. ' +
          message(error),
      );
    }
    result.kept_remote = choices.map((d) => d.key);
    const removed = removedKeys.length;
    const updatedLocal = choices.length - removed;
    success(
      removed && updatedLocal
        ? 'Updated ' +
            updatedLocal +
            ' and removed ' +
            removed +
            ' local source string(s) from the draft.'
        : removed
          ? 'Removed ' + removed + ' local source string(s) missing from the draft.'
          : 'Updated ' + updatedLocal + ' local source string(s) from the draft.',
    );
  }
  afterPush(config, plan.entries);
  remember(config, base, synced, !!index, removedKeys);
}
