import { warn } from './output.js';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { compare } from './catalog.js';
import {
  isObject,
  message,
  type Config,
  type Values,
  type Catalog,
  type Strings,
  type ImportPayload,
} from './types.js';
import { readText, atomicWrite } from './workspace.js';

const index = '.x-locale/push-index.json';
const pending = '.x-locale/push-index.pending';
const rejected = new Set([400, 401, 403, 404, 409, 413, 415, 422]);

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
        'push-index.pending is present from an interrupted push or pull. Performing a full push.',
      );
    return null;
  }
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
      if (report) warn('push-index scope does not match this run. Performing a full push.');
      return null;
    }
  } catch {
    /* An unreadable index must never suppress an import. */
  }
  if (report) warn('push-index.json is missing or invalid. Performing a full push.');
  return null;
}

export const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

function hashes(values: Values): Values {
  const entries: Values = new Map();
  for (const [key, text] of values) entries.set(key, digest(text));
  return entries;
}

export interface PushPlan {
  entries: Values;
  partial: boolean;
  removed: string[];
  changed: Set<string>;
}

export function preparePush(local: Values, prior: Values | null): PushPlan {
  const entries = new Map(prior);
  const changed = new Set<string>();
  for (const [key, digest] of hashes(local)) {
    if (prior?.get(key) !== digest) changed.add(key);
    entries.set(key, digest);
  }
  const removed = prior ? [...prior.keys()].filter((key) => !local.has(key)) : [];
  return { entries, partial: !!prior, removed, changed };
}

export function payload(config: Config, modules: Catalog, plan: PushPlan): ImportPayload {
  const base_language = config.base_language;
  const delta = (slug: string, strings: Strings) =>
    Object.fromEntries(
      Object.entries(strings).filter(([key]) => plan.changed.has(slug ? slug + '/' + key : key)),
    );
  if (config.layout === 'flat') return { base_language, strings: delta('', modules.get('')!) };
  const body: Record<string, Record<string, Strings>> = Object.create(null);
  for (const [slug, strings] of modules) {
    const values = delta(slug, strings);
    if (!plan.partial || Object.keys(values).length) body[slug] = { [base_language]: values };
  }
  return { base_language, modules: body };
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
        '). The next push may resend the same keys.',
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
