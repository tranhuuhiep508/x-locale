import { warn } from './output.js';
import fs from 'node:fs';
import type { Difference } from './comparison.js';
import { compare } from './catalog.js';
import {
  isObject,
  message,
  type Config,
  type Values,
  type Catalog,
  type ImportPayload,
  type ExpectedSources,
  type SourceVersion,
} from './types.js';
import { digest, readText, atomicWrite } from './workspace.js';

const index = '.x-locale/push-index.json';
const pending = '.x-locale/push-index.pending';
const rejected = new Set([400, 401, 403, 404, 405, 409, 413, 415, 422]);

export function scope(config: Config) {
  return {
    version: 2,
    project_id: config.project,
    api_origin: config.api_url,
    output_dir: config.output_dir,
    layout: config.layout,
    base_locale: config.base_language,
  };
}

export function previous(config: Config, report = false): Values | null {
  if (fs.existsSync(pending)) {
    if (report)
      warn(
        'push-index.pending is present from an interrupted push or pull. Checking the live draft.',
      );
    return null;
  }
  return readIndex(config, report);
}

export function readIndex(config: Config, report = false): Values | null {
  if (!fs.existsSync(index)) return null;
  try {
    const doc: unknown = JSON.parse(readText(index));
    if (isObject(doc) && isObject(doc.entries)) {
      if (typeof doc.api_origin === 'string')
        doc.api_origin = doc.api_origin.trim().replace(/\/+$/, '');
      if (Object.entries(scope(config)).every(([key, value]) => doc[key] === value)) {
        return new Map(
          Object.entries(doc.entries).filter(
            (entry): entry is [string, string] =>
              typeof entry[1] === 'string' && /^[a-f0-9]{64}$/.test(entry[1]),
          ),
        );
      }
      if (report) warn('push-index scope does not match this run. Checking the live draft.');
      return null;
    }
  } catch {
    /* An unreadable index must never suppress an import. */
  }
  if (report) warn('push-index.json is missing or invalid. Checking the live draft.');
  return null;
}

function hashes(values: Values): Values {
  const entries: Values = new Map();
  for (const [key, text] of values) entries.set(key, digest(text));
  return entries;
}

export interface PushPlan {
  payload: ImportPayload;
  entries: Values;
  count: number;
  changed: Set<string>;
  verified: Values;
  expected: ExpectedSources;
}

export function preparePush(
  config: Config,
  modules: Catalog,
  local: Values,
  prior: Values | null,
  changed: Set<string>,
  differences: Difference[],
  versions: Map<string, SourceVersion>,
): PushPlan {
  // On recovery, retain evidence of previously tracked keys absent from the
  // draft. An interrupted baseline must not resolve any live differences.
  const interrupted = !prior && fs.existsSync(pending) ? readIndex(config) : null;
  const entries = new Map(prior ?? interrupted);
  const verified = new Map(local);
  const expected: PushPlan['expected'] = Object.create(null);
  // Keep verified matches. Advance other baselines only for the selected batch.
  for (const { key, remote } of differences) {
    if (interrupted && remote !== undefined) entries.delete(key);
    if (!changed.has(key)) verified.delete(key);
    else if (remote === undefined) expected[key] = null;
    else {
      const version = versions.get(key);
      if (!version) throw new Error('Missing draft version for ' + JSON.stringify(key));
      expected[key] = { ...version, source_hash: digest(remote) };
    }
  }
  for (const [key, text] of verified) entries.set(key, digest(text));
  const base = config.base_language;
  let payload: ImportPayload;
  if (config.layout === 'flat') {
    payload = {
      base_language: base,
      strings: Object.fromEntries(Array.from(changed, (key) => [key, local.get(key)!])),
    };
  } else {
    payload = { base_language: base, modules: Object.create(null) };
    for (const [slug, strings] of modules) {
      const delta = Object.fromEntries(
        Object.entries(strings).filter(([key]) => changed.has(slug + '/' + key)),
      );
      if (Object.keys(delta).length) payload.modules[slug] = { [base]: delta };
    }
  }
  return { payload, entries, count: changed.size, changed, verified, expected };
}

// Keep a marker after any ambiguous outcome, including a failed index write.
export function markPending() {
  try {
    fs.closeSync(fs.openSync(pending, 'wx'));
    return true;
  } catch (error) {
    if (!isObject(error) || error.code !== 'EEXIST') throw error;
    if (!fs.lstatSync(pending).isFile()) throw new Error('Invalid push-index.pending file.');
    return false;
  }
}

export function clearRejected(created: boolean, error: unknown) {
  if (created && isObject(error) && typeof error.status === 'number' && rejected.has(error.status))
    fs.unlinkSync(pending);
}

function persist(config: Config, entries: Values, clear: boolean) {
  try {
    const sorted = Object.fromEntries([...entries].sort(([a], [b]) => compare(a, b)));
    atomicWrite(index, JSON.stringify({ ...scope(config), entries: sorted }, null, 2) + '\n');
    if (clear) fs.rmSync(pending, { force: true });
  } catch (error) {
    warn(
      'push-index.json could not be saved (' +
        message(error) +
        '). The next push may require additional review.',
    );
  }
}

export function afterPush(config: Config, entries: Values) {
  persist(config, entries, true);
}

export function afterPull(config: Config, values: Values, created: boolean) {
  if (config.stage === 'draft') return persist(config, hashes(values), created);
  // A production export in a separate directory must not invalidate the working index.
  if (!created) return;
  try {
    fs.rmSync(index, { force: true });
    fs.rmSync(pending, { force: true });
    warn('Public source downloaded. Check the draft before the next full push.');
  } catch (error) {
    warn('push-index could not be removed (' + message(error) + ').');
  }
}
