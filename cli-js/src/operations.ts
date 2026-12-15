import {
  isObject,
  type Config,
  type Stage,
  type PushOptions,
  type Snapshot,
  type ImportResult,
  type SyncState,
} from './types.js';
import { flatten, localCatalog, remoteCatalog } from './catalog.js';
import { projectRequest, waitForJob } from './client.js';
import { validateState, validateExport, validateResult, rejectDeleted } from './validation.js';
import { preparePush, markPending, clearRejected, afterPush, afterPull } from './push-index.js';
import { planPull, applyPull } from './pull.js';
import { pushReport, pullReport, statusReport } from './report.js';

async function syncState(config: Config, stage: Stage) {
  const state = await projectRequest(config, 'sync-state', 'Sync-state fetch', {
    layout: config.layout,
    stage,
  });
  validateState(config, state, stage);
  return state;
}

async function download(
  config: Config,
  action: string,
  locale?: string,
  priorState?: SyncState,
): Promise<Snapshot> {
  const query: Record<string, string> = { layout: config.layout, stage: config.stage };
  if (locale) query.locale = locale;
  const data = await projectRequest(config, 'export', action, query);
  const state = priorState ?? (await syncState(config, config.stage));
  return { data: validateExport(config, data, state, locale), state, locale };
}

export async function push(config: Config, { full = false, dryRun = false }: PushOptions = {}) {
  const start = performance.now();
  const modules = localCatalog(config, true);
  const local = flatten(modules);
  const state = await syncState(config, 'draft');
  rejectDeleted(config, state, local);
  const plan = preparePush(config, modules, local, full);
  const ready = performance.now();
  let result: ImportResult | undefined;
  if (plan.count || !plan.partial) {
    const query: Record<string, boolean> = { dry_run: dryRun };
    if (plan.partial) query.partial = true;
    const created = !dryRun && markPending();
    try {
      let response = await projectRequest(config, 'strings/import', 'Push', query, plan.payload);
      if (
        isObject(response) &&
        typeof response.job_id === 'string' &&
        response.job_id &&
        !Object.hasOwn(response, 'created')
      )
        response = await waitForJob(config, response.job_id);
      validateResult(response, dryRun);
      result = response;
    } catch (error) {
      clearRejected(created, error);
      throw error;
    }
    if (!dryRun) afterPush(config, plan.entries);
  }
  pushReport(config, plan, result, { full, dryRun, start, ready, modules: modules.size });
}

export async function pull(config: Config) {
  const locale = config.locales.length === 1 ? config.locales[0] : undefined;
  const snapshot = await download(config, 'Pull', locale);
  const plan = planPull(config, snapshot.data);
  const created = plan.baseTouched && markPending();
  const report = applyPull(plan);
  if (plan.baseTouched) afterPull(config, flatten(remoteCatalog(config, snapshot.data, false)), created);
  pullReport(config, report, snapshot.state);
  return snapshot;
}

export async function status(config: Config, snapshot?: Snapshot) {
  const base = config.base_language;
  const { data, state } =
    !snapshot || (snapshot.locale && snapshot.locale !== base)
      ? await download(config, 'Status fetch', base, snapshot?.state)
      : snapshot;
  const local = flatten(localCatalog(config));
  const remote = flatten(remoteCatalog(config, data));
  const blocking = statusReport(config, local, remote, state, !!snapshot);
  if (blocking) process.exitCode = 1;
}
