import { CliError } from './output.js';
import {
  isObject,
  type Config,
  type SyncState,
  type Stage,
  type Values,
  type CatalogExport,
  type LocaleMaps,
  type Manifest,
  type ImportResult,
} from './types.js';
import { localeCode } from './config.js';
import { compare, moduleSlug } from './catalog.js';

function requireField(valid: boolean, field: string, expected: string): asserts valid {
  if (!valid)
    throw new CliError(
      4,
      'Invalid server response at ' +
        field +
        ': expected ' +
        expected +
        '. Update the backend before using this CLI.',
    );
}

function validIdentity(config: Config, key: unknown): key is string {
  if (!key || typeof key !== 'string') return false;
  if (config.layout === 'flat') return true;
  const slash = key.indexOf('/');
  const module = key.slice(0, slash);
  return slash > 0 && slash < key.length - 1 && (moduleSlug(module) || module === '_unassigned');
}

export function validateState(
  config: Config,
  state: unknown,
  stage: Stage,
  { requireKeys = false, requirePublishedOnly = false } = {},
): asserts state is SyncState {
  requireField(isObject(state), 'sync-state', 'an object');
  requireField(state.layout === config.layout, 'sync-state.layout', config.layout);
  requireField(state.stage === stage, 'sync-state.stage', stage);
  requireField(
    !('allow_duplicate_keys' in state) || typeof state.allow_duplicate_keys === 'boolean',
    'sync-state.allow_duplicate_keys',
    'a boolean',
  );
  requireField(localeCode(state.base_language), 'sync-state.base_language', 'a locale code');
  const codes = state.locales;
  requireField(
    Array.isArray(codes) &&
      codes.every(localeCode) &&
      codes.includes(state.base_language) &&
      new Set(codes).size === codes.length,
    'sync-state.locales',
    'unique locale codes including the base language',
  );
  const identityFields = ['pending_remove', 'tombstones'];
  if (requireKeys || 'keys' in state) identityFields.push('keys');
  if (requireKeys || requirePublishedOnly || 'published_only' in state)
    identityFields.push('published_only');
  for (const field of identityFields) {
    requireField(
      Array.isArray(state[field]) && state[field].every((key) => validIdentity(config, key)),
      'sync-state.' + field,
      'a list of string identities',
    );
  }
  if (state.base_language !== config.base_language) {
    throw new Error(
      "Configured base language '" +
        config.base_language +
        "' does not match project base language '" +
        state.base_language +
        "'. Refresh config with loc init.",
    );
  }
}

export function partitionDeleted(config: Config, state: SyncState, local: Values) {
  const identity = (key: string) =>
    config.layout === 'modular' && !state.allow_duplicate_keys ? key.slice(key.indexOf('/') + 1) : key;
  const pendingSet = new Set(state.pending_remove.map(identity));
  const tombstoneSet = new Set(state.tombstones.map(identity));
  const pending: string[] = [];
  const tombstones: string[] = [];
  const skipped = new Set<string>();
  for (const key of [...local.keys()].sort(compare)) {
    const id = identity(key);
    if (pendingSet.has(id)) {
      pending.push(key);
      skipped.add(key);
    } else if (tombstoneSet.has(id)) {
      tombstones.push(key);
      skipped.add(key);
    }
  }
  return { pending, tombstones, skipped };
}

export function validateResult(result: unknown, dryRun: boolean): asserts result is ImportResult {
  const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const diff = isObject(result) ? result.diff : undefined;
  if (
    !isObject(result) ||
    result.dry_run !== dryRun ||
    !count(result.created) ||
    !count(result.updated) ||
    ('total' in result && !count(result.total)) ||
    (diff != null &&
      (!isObject(diff) ||
        ['create', 'update', 'orphan'].some(
          (key) =>
            (diff[key] != null && !Array.isArray(diff[key])) ||
            (diff[key + '_count'] != null && !count(diff[key + '_count'])),
        )))
  ) {
    throw new CliError(4, 'Push failed: server returned an invalid import result.');
  }
}

function sameSet(list: unknown, expected: Set<string>): list is string[] {
  return (
    Array.isArray(list) &&
    list.length === expected.size &&
    new Set(list).size === list.length &&
    list.every((item) => expected.has(item))
  );
}

export function validateExport(
  config: Config,
  data: unknown,
  state: SyncState,
  locale?: string,
): CatalogExport {
  const expected = new Set(locale ? [locale] : state.locales);
  requireField(!locale || state.locales.includes(locale), 'export locales', 'current project locales');
  function maps(value: unknown, field: string): asserts value is LocaleMaps {
    requireField(
      isObject(value) && sameSet(Object.keys(value), expected),
      field,
      'locale maps for ' + [...expected].join(', '),
    );
    for (const [code, strings] of Object.entries(value)) {
      requireField(
        isObject(strings) && Object.values(strings).every((v) => typeof v === 'string'),
        field + '.' + code,
        'an object of string keys and string values',
      );
    }
  }
  if (config.layout === 'flat') {
    maps(data, 'export');
    return { layout: 'flat', maps: data };
  }
  requireField(isObject(data) && isObject(data.modules), 'export.modules', 'an object');
  const modules: Record<string, LocaleMaps> = Object.create(null);
  for (const [name, value] of Object.entries(data.modules)) {
    requireField(moduleSlug(name), 'export.modules', 'safe module slugs');
    maps(value, 'export.modules.' + name);
    modules[name] = value;
  }
  maps(data.unassigned, 'export.unassigned');
  function validateManifest(m: unknown): asserts m is Manifest {
    requireField(isObject(m), 'export.manifest', 'an object');
    requireField(
      sameSet(m.modules, new Set(Object.keys(modules))),
      'export.manifest.modules',
      'a list matching the export',
    );
    requireField(sameSet(m.locales, expected), 'export.manifest.locales', 'a list matching the export');
    requireField(
      m.base_language === state.base_language,
      'export.manifest.base_language',
      state.base_language,
    );
    requireField(
      !('content_hash' in m) || typeof m.content_hash === 'string',
      'export.manifest.content_hash',
      'a string',
    );
  }
  validateManifest(data.manifest);
  return { layout: 'modular', modules, unassigned: data.unassigned, manifest: data.manifest };
}
