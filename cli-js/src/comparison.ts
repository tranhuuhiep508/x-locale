import fs from 'node:fs';
import { compare } from './catalog.js';
import { previous, readIndex, scope } from './push-index.js';
import { isObject, type Config, type Stage, type SyncState, type Values } from './types.js';
import { digest, atomicWrite, readText } from './workspace.js';
import { warn } from './output.js';

const directory = '.x-locale/history';
function pathFor(config: Config, locale: string) {
  return directory + '/' + digest(JSON.stringify([scope(config), locale])) + '.json';
}

interface History {
  last?: Stage;
  draft?: Record<string, string>;
  public?: Record<string, string>;
}

function history(config: Config, locale: string): History {
  try {
    if (!fs.lstatSync(directory).isDirectory()) return {};
    const file = pathFor(config, locale);
    if (!fs.lstatSync(file).isFile()) return {};
    const data: unknown = JSON.parse(readText(file));
    if (!isObject(data) || (data.last !== 'draft' && data.last !== 'public')) return {};
    for (const stage of ['draft', 'public']) {
      const values = data[stage];
      if (
        values !== undefined &&
        (!isObject(values) || !Object.values(values).every((v) => typeof v === 'string'))
      )
        return {};
    }
    return data;
  } catch {
    return {};
  }
}

export function remember(config: Config, locale: string, values: Values, partial = false) {
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(directory).isDirectory()) throw new Error();
    const ignore = directory + '/.gitignore';
    if (!fs.existsSync(ignore)) atomicWrite(ignore, '*\n', 0o600);
    if (!fs.lstatSync(ignore).isFile() || readText(ignore).trim() !== '*') throw new Error();
    const old = history(config, locale);
    const next = {
      ...old,
      last: config.stage,
      [config.stage]: {
        ...(partial ? old[config.stage] : {}),
        ...Object.fromEntries(values),
      },
    };
    atomicWrite(pathFor(config, locale), JSON.stringify(next) + '\n', 0o600);
  } catch {
    warn('Could not save private sync history. Future changes may need confirmation.');
  }
}

function baseline(config: Config, locale: string, index = previous(config), forWrite = false) {
  const saved = history(config, locale);
  const source = locale === config.base_language && config.stage === 'draft';
  // A download protects edits since the last file write, even when switching
  // stages. Status and diff describe only the stage the user selected.
  const stage = forWrite && !source ? (saved.last ?? config.stage) : config.stage;
  // Interrupted writes invalidate the baseline, but a known key must never
  // become an automatic create just because the marker is present.
  const known = source && !index ? readIndex(config) : index;
  const values = new Map(Object.entries(saved[stage] ?? {}));
  return (key: string) => {
    const text = values.get(key);
    if (source && !(config.layout === 'modular' && key.startsWith('_unassigned/'))) {
      // The push index may have changed independently of this cache.
      const hash = index?.get(key);
      return {
        hash,
        text: text !== undefined && digest(text) === hash ? text : undefined,
        known: known?.has(key) || text !== undefined || Object.hasOwn(saved.public ?? {}, key),
      };
    }
    return { text, hash: text === undefined ? undefined : digest(text), known: false };
  };
}

export type SourceChange =
  | 'new'
  | 'local_changed'
  | 'remote_changed'
  | 'unverified'
  | 'conflict'
  | 'local_deleted'
  | 'remote_deleted'
  | 'pending_remove'
  | 'tombstone';

export type Kind =
  | 'remote_deleted'
  | 'push'
  | 'pull'
  | 'conflict'
  | 'uncertain'
  | 'local'
  | 'pending'
  | 'tombstone'
  | 'unassigned';
export interface Difference {
  key: string;
  locale: string;
  kind: Kind;
  classification?: SourceChange;
  previous?: string;
  local?: string;
  remote?: string;
}

export function comparator(
  config: Config,
  state: SyncState,
  locale: string,
  index?: Values | null,
  forWrite = false,
) {
  const prior = baseline(config, locale, index, forWrite);
  const modular = config.layout === 'modular';
  const identity = (key: string) =>
    modular && !state.allow_duplicate_keys ? key.slice(key.indexOf('/') + 1) : key;
  const pending = new Set(state.pending_remove.map(identity));
  const tombstones = new Set(state.tombstones.map(identity));
  return (key: string, local?: string, remote?: string): Difference | undefined => {
    const unassigned = modular && key.startsWith('_unassigned/');
    const pushable = locale === config.base_language && config.stage === 'draft' && !unassigned;
    const { hash, text, known } = prior(key);
    let kind: Kind;
    if (config.stage === 'draft' && local !== undefined && pending.has(identity(key)))
      kind = 'pending';
    else if (config.stage === 'draft' && local !== undefined && tombstones.has(identity(key)))
      kind = 'tombstone';
    else if (local === remote) return;
    else if (local === undefined) {
      if (!hash) kind = 'pull';
      else kind = remote !== undefined && digest(remote) !== hash ? 'conflict' : 'local';
    } else if (!forWrite && remote === undefined && known) kind = 'remote_deleted';
    else if (hash && digest(local) === hash) kind = 'pull';
    else if (remote === undefined && unassigned) kind = 'unassigned';
    else if (remote === undefined && !hash) kind = pushable ? 'push' : 'local';
    else if (!hash) kind = 'uncertain';
    else if (remote === undefined || digest(remote) !== hash) kind = 'conflict';
    else kind = pushable ? 'push' : 'local';
    return { key, locale, kind, local, remote, previous: text };
  };
}

function classify(change: Difference): SourceChange {
  if (change.kind === 'pending') return 'pending_remove';
  if (change.kind === 'tombstone' || change.kind === 'remote_deleted') return change.kind;
  if (change.local === undefined)
    return change.kind === 'pull' ? 'remote_changed' : 'local_deleted';
  if (change.remote === undefined) return 'new';
  if (change.kind === 'push') return 'local_changed';
  if (change.kind === 'pull') return 'remote_changed';
  return change.kind === 'conflict' ? 'conflict' : 'unverified';
}

export function differences(
  config: Config,
  state: SyncState,
  locale: string,
  local: Values,
  remote: Values,
  index?: Values | null,
) {
  const check = comparator(config, state, locale, index);
  const changes: Difference[] = [];
  const keys = [...new Set([...local.keys(), ...remote.keys()])].sort(compare);
  for (const key of keys) {
    const change = check(key, local.get(key), remote.get(key));
    if (!change) continue;
    if (
      config.stage === 'draft' &&
      locale === config.base_language &&
      !(config.layout === 'modular' && key.startsWith('_unassigned/'))
    )
      change.classification = classify(change);
    changes.push(change);
  }
  return { changes, matched: keys.length - changes.length };
}
