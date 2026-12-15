import { flatten, localCatalog, remoteCatalog } from './catalog.js';
import { projectRequest, waitForJob } from './client.js';
import { validateState, validateExport, validateResult, rejectDeleted } from './validation.js';
import { preparePush, markPending, clearRejected, afterPush, afterPull } from './push-index.js';
import { planPull, applyPull } from './pull.js';
import { pushReport, pullReport, statusReport } from './report.js';

async function syncState(config, stage) {
  const state = await projectRequest(config, 'sync-state', 'Sync-state fetch', {
    layout: config.layout,
    stage,
  });
  return validateState(config, state, stage);
}

async function download(config, action, locale, priorState) {
  const query = { layout: config.layout, stage: config.stage };
  if (locale) query.locale = locale;
  const data = await projectRequest(config, 'export', action, query);
  const state = priorState ?? (await syncState(config, config.stage));
  validateExport(config, data, state, locale);
  return { data, state, locale };
}

export async function push(config, { full = false, dryRun = false } = {}) {
  const start = performance.now();
  const modules = localCatalog(config, true);
  const local = flatten(modules);
  const state = await syncState(config, 'draft');
  rejectDeleted(config, state, local);
  const plan = preparePush(config, modules, local, full);
  const ready = performance.now();
  let result;
  if (plan.count || !plan.partial) {
    const query = { dry_run: dryRun };
    if (plan.partial) query.partial = true;
    const created = !dryRun && markPending();
    try {
      result = await projectRequest(config, 'strings/import', 'Push', query, plan.payload);
      if (result?.job_id && !Object.hasOwn(result, 'created'))
        result = await waitForJob(config, result.job_id);
      validateResult(result, dryRun);
    } catch (error) {
      clearRejected(created, error);
      throw error;
    }
    if (!dryRun) afterPush(config, plan.entries);
  }
  pushReport(config, plan, result, { full, dryRun, start, ready, modules: modules.size });
}

export async function pull(config) {
  const locale = config.locales.length === 1 ? config.locales[0] : undefined;
  const snapshot = await download(config, 'Pull', locale);
  const plan = planPull(config, snapshot.data);
  const created = plan.baseTouched && markPending();
  applyPull(plan);
  if (plan.baseTouched) afterPull(config, flatten(remoteCatalog(config, snapshot.data, false)), created);
  pullReport(config, plan, snapshot.state);
  return snapshot;
}

export async function status(config, snapshot) {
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
