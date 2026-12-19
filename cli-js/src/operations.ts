import fs from 'node:fs';
import {
  isObject,
  type Config,
  type PushOptions,
  type Snapshot,
  type ImportResult,
  type SyncState,
  type Values,
  type LocaleMaps,
} from './types.js';
import { flatten, localCatalog, remoteCatalog, reviewedCatalog } from './catalog.js';
import { projectRequest, waitForJob } from './client.js';
import { validateState, validateExport, validateResult, sourceVersions } from './validation.js';
import {
  preparePush,
  previous,
  markPending,
  clearRejected,
  afterPush,
  afterPull,
  type PushPlan,
} from './push-index.js';
import {
  planPull,
  applyPull,
  preview,
  fingerprints,
  checkUnchanged,
  type FileChange,
} from './pull.js';
import { selectUpload } from './selection.js';
import { pushReport, pullReport, statusReport } from './report.js';
import { differences, remember, type Difference } from './comparison.js';
import { CliError, consent, line, outcome, progress, result, success, warn } from './output.js';

async function syncState(config: Config) {
  const { layout, stage } = config;
  const state = await projectRequest(config, 'sync-state', 'Sync-state fetch', { layout, stage });
  validateState(config, state, stage);
  return state;
}

async function download(config: Config, state: SyncState, selection: string[], review = false) {
  const { layout, stage } = config;
  const locale =
    selection.length === 1 && state.locales.includes(selection[0]) ? selection[0] : undefined;
  const data = await projectRequest(config, 'export', 'Export', {
    layout,
    stage,
    ...(locale ? { locale } : {}),
    ...(review ? { source_versions: true } : {}),
  });
  if (review) {
    if (!isObject(data) || !isObject(data.source_versions))
      throw new CliError(
        4,
        'Draft versions unavailable. Please upgrade the backend before pushing.',
      );
    return {
      data: validateExport(config, data.export, state, locale),
      state,
      locale,
      versions: data.source_versions,
    };
  }
  return { data: validateExport(config, data, state, locale), state, locale };
}

function select(config: Config, state: SyncState, targetsOnly = false) {
  const locales = config.locales.length ? config.locales : state.locales;
  return targetsOnly ? locales.filter((code) => code !== config.base_language) : locales;
}

export async function status(config: Config, opts: PushOptions & { locales?: string }, diff = false) {
  const state = await syncState(config);
  const locales =
    opts.all || opts.locales !== undefined ? select(config, state) : [config.base_language];
  const { data } = await download(config, state, locales);
  const changes: Difference[] = [];
  const index = previous(config);
  let matched = 0;
  for (const locale of locales) {
    const local = flatten(localCatalog(config, false, locale));
    const remote = state.locales.includes(locale)
      ? flatten(remoteCatalog(config, data, true, locale))
      : new Map();
    const compared = differences(config, state, locale, local, remote, index);
    matched += compared.matched;
    changes.push(...compared.changes);
    if (!state.locales.includes(locale))
      warn('Retired or unknown locale ' + locale + '. Pull will prune its local files.');
  }
  statusReport(config, locales, changes, matched, diff);
}

async function prepareUpload(config: Config, opts: PushOptions, syncDraft = false) {
  const start = performance.now();
  const { modules, checkSources } = reviewedCatalog(config);
  const local = flatten(modules);
  const state = await syncState(config);
  const index = previous(config, true);
  // Project from exactly the snapshot reviewed by the user.
  const selection = syncDraft ? select(config, state, opts.targetsOnly) : [];
  const share = selection.includes(config.base_language);
  const snapshot = await download(config, state, share ? selection : [config.base_language], true);
  const shared = share ? snapshot : undefined;
  const remote = flatten(remoteCatalog(config, snapshot.data, false));
  const versions = sourceVersions(snapshot.versions, remote.keys());
  const { changes, matched } = differences(
    config,
    state,
    config.base_language,
    local,
    remote,
    index,
  );
  const review = await selectUpload(changes, matched, !!opts.dryRun);
  const plan = preparePush(config, modules, local, index, review.selected, changes, versions);
  return { plan, local, start, shared, review, state, checkSources };
}

async function upload(
  config: Config,
  opts: PushOptions,
  { plan, review, start, checkSources }: Awaited<ReturnType<typeof prepareUpload>>,
) {
  const dryRun = !!opts.dryRun;
  if (!dryRun) checkSources();
  const ready = performance.now();
  let response: ImportResult | undefined;
  if (plan.count) {
    const query = { dry_run: dryRun, partial: true };
    const created = !dryRun && markPending();
    const indicator = progress(dryRun ? 'Checking upload' : 'Uploading changes');
    try {
      let data = await projectRequest(config, 'strings/import/checked', 'Push', query, {
        ...plan.payload,
        expected_sources: plan.expected,
      });
      if (
        isObject(data) &&
        typeof data.job_id === 'string' &&
        data.job_id &&
        !Object.hasOwn(data, 'created')
      )
        data = await waitForJob(config, data.job_id, indicator);
      validateResult(data, dryRun);
      // The checked endpoint commits every selected change or rejects the batch.
      // Do not mark unconfirmed values as synchronized after a malformed response.
      if (!dryRun && data.created + data.updated !== plan.count)
        throw new CliError(
          4,
          'Push returned unexpected change counts. Check loc diff before retrying.',
        );
      response = data;
    } catch (error) {
      clearRejected(created, error);
      if (isObject(error) && (error.status === 404 || error.status === 405))
        throw new CliError(
          4,
          'Checked push unavailable. Check the project and upgrade the backend.',
        );
      throw error;
    } finally {
      indicator.stop();
    }
  }
  pushReport(config, plan, review, response, opts, start, ready);
  if (dryRun || !plan.verified.size) return;
  // Sync must leave the pending marker and prior history intact until it
  // has verified the committed draft. A plain push trusts the import response.
  return function commitUpload() {
    afterPush(config, plan.entries);
    remember(config, config.base_language, plan.verified, true);
  };
}

export async function push(config: Config, opts: PushOptions) {
  const draft: Config = { ...config, stage: 'draft' };
  const commitUpload = await upload(draft, opts, await prepareUpload(draft, opts));
  commitUpload?.();
}

// Project an import onto the draft for preview only. The real pull always
// fetches and validates the committed server export again.
function project(snapshot: Snapshot, plan: PushPlan) {
  const { data, state } = snapshot;
  const payload = plan.payload;
  if (state.stage === 'public') return;
  const base = state.base_language;
  if (data.layout === 'flat' && 'strings' in payload && data.maps[base])
    data.maps[base] = { ...data.maps[base], ...payload.strings };
  if (data.layout === 'modular' && 'modules' in payload) {
    for (const [slug, maps] of Object.entries(payload.modules)) {
      if (!data.modules[slug] && Object.keys(maps[base]).length) {
        const empty: LocaleMaps = Object.fromEntries(data.manifest.locales.map((c) => [c, {}]));
        data.modules[slug] = empty;
        data.manifest.modules.push(slug);
      }
      const target = data.modules[slug];
      if (target?.[base]) target[base] = { ...target[base], ...maps[base] };
    }
    if (plan.count) delete data.manifest.content_hash;
  }
}

async function fetchDownload(
  config: Config,
  opts: PushOptions,
  projection?: Awaited<ReturnType<typeof prepareUpload>>,
) {
  const state = projection?.shared?.state ?? (await syncState(config));
  const locales = select(config, state, opts.targetsOnly);
  const selected = { ...config, locales };
  const snapshot = projection?.shared ?? (await download(config, state, locales));
  if (projection) project(snapshot, projection.plan);
  return { selected, snapshot };
}

function prepareDownload(
  { selected, snapshot }: Awaited<ReturnType<typeof fetchDownload>>,
  opts: PushOptions,
) {
  const plan = planPull(selected, snapshot);
  const versions = opts.dryRun ? undefined : fingerprints(plan);
  return { config: selected, snapshot, plan, versions, files: preview(selected, snapshot, plan) };
}

function hazards(files: FileChange[]) {
  return files.flatMap((file) => file.risks.map((reason) => file.file + ': ' + reason));
}

async function approve(files: FileChange[], opts: PushOptions, approved: string[] = []) {
  const prior = new Set(approved);
  const risks = hazards(files).filter((r) => !prior.has(r));
  if (!risks.length || opts.dryRun) return;
  result.risks = risks;
  if (!opts.force)
    await consent('Pull would overwrite local data:\n' + risks.slice(0, 20).join('\n'));
}

function writeDownload(
  { config, snapshot, plan, versions, files }: ReturnType<typeof prepareDownload>,
  opts: PushOptions,
) {
  if (!opts.dryRun) {
    if (versions) {
      const current = planPull(config, snapshot);
      const now = fingerprints(current);
      if (versions.size !== now.size || [...versions.keys()].some((file) => !now.has(file)))
        throw new CliError(5, 'Download paths changed since preview. Inspect the workspace and retry.');
      checkUnchanged(versions, now);
    }
    const track = plan.baseTouched && (config.stage === 'draft' || !!previous(config));
    const created = track && markPending();
    applyPull(plan);
    if (track) afterPull(config, flatten(remoteCatalog(config, snapshot.data, false)), created);
    for (const code of config.locales) {
      const values = snapshot.state.locales.includes(code)
        ? flatten(remoteCatalog(config, snapshot.data, true, code))
        : new Map();
      remember(config, code, values);
    }
  }
  pullReport(config, files, !!opts.dryRun);
}

export async function pull(config: Config, opts: PushOptions) {
  const prepared = prepareDownload(await fetchDownload(config, opts), opts);
  await approve(prepared.files, opts);
  writeDownload(prepared, opts);
}

function verifyUpload(local: Values, plan: PushPlan, snapshot: Snapshot, config: Config) {
  const remote = flatten(remoteCatalog(config, snapshot.data, false));
  const changed = [...plan.changed].filter((key) => local.get(key) !== remote.get(key));
  if (changed.length)
    throw new CliError(
      5,
      'Source text differs after upload. Local files were preserved. Check loc diff: ' +
        changed.slice(0, 20).join(', '),
    );
}

export async function sync(config: Config, opts: PushOptions) {
  const draft: Config = { ...config, stage: 'draft' };
  const prepared = await prepareUpload(draft, opts, config.stage === 'draft');
  const { protectSource, unsafe, lists } = prepared.review;
  if (protectSource)
    warn(
      'Unresolved source keys. Sync will download targets only and preserve local source files.',
    );
  const options = {
    ...opts,
    targetsOnly: protectSource || config.stage === 'public' || opts.targetsOnly,
  };
  const skipDownload = protectSource && !select(config, prepared.state, true).length;
  const projected = skipDownload
    ? undefined
    : prepareDownload(await fetchDownload(config, options, prepared), options);
  if (projected) await approve(projected.files, options);
  else line('No target locales selected. Skipping download.');
  const commitUpload = await upload(draft, opts, prepared);
  if (opts.dryRun) {
    if (projected) writeDownload(projected, opts);
    else pullReport(config, [], true);
    return;
  }
  try {
    const downloaded = projected ? await fetchDownload(config, options) : undefined;
    const snapshot = downloaded?.snapshot;
    const check =
      snapshot?.state.stage === 'draft' &&
      (!snapshot.locale || snapshot.locale === config.base_language)
        ? snapshot
        : await download(draft, await syncState(draft), [config.base_language]);
    verifyUpload(prepared.local, prepared.plan, check, draft);
    commitUpload?.();
    if (projected && downloaded) {
      const actual = prepareDownload(downloaded, options);
      if (projected.versions && actual.versions)
        checkUnchanged(projected.versions, actual.versions);
      await approve(actual.files, options, hazards(projected.files));
      writeDownload(actual, opts);
    } else pullReport(config, [], false);
    const remaining = differences(
      draft,
      check.state,
      draft.base_language,
      flatten(localCatalog(draft)),
      flatten(remoteCatalog(draft, check.data)),
    );
    result.summary = { remaining: remaining.changes.length };
    line('Sync summary');
    if (remaining.changes.length) {
      statusReport(draft, [draft.base_language], remaining.changes, remaining.matched, false);
      const intentional = new Set([...lists.skipped, ...lists.removed_locally]);
      if (unsafe) outcome(5);
      else if (
        remaining.changes.every(
          (d) =>
            intentional.has(d.key) &&
            ['local_changed', 'unverified', 'local_deleted'].includes(d.classification ?? '') &&
            d.kind !== 'conflict',
        )
      )
        outcome(0);
    } else success('Draft source and selected downloads are up to date.');
  } catch (error) {
    result.partial = true;
    warn('Push completed, but sync could not finish. Check loc status before retrying.');
    throw error;
  }
}

export async function doctor(config: Config) {
  const state = await syncState(config);
  const locales = select(config, state);
  const snapshot = await download(config, state, locales);
  planPull({ ...config, locales }, snapshot);
  for (const locale of locales) localCatalog(config, false, locale);
  fs.accessSync('.x-locale', fs.constants.W_OK);
  fs.accessSync(process.platform === 'darwin' ? '/usr/bin/perl' : '/usr/bin/flock', fs.constants.X_OK);
  if (fs.existsSync(config.output_dir)) fs.accessSync(config.output_dir, fs.constants.W_OK);
  else warn('Output directory is missing. Run loc pull to create it.');
  if (fs.existsSync('.x-locale/push-index.pending'))
    warn('An interrupted operation requires a fresh draft comparison.');
  result.locales = locales;
  success('Connected. Project, authentication, locale files and workspace checks passed.');
}
