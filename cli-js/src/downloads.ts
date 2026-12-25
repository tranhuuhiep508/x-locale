import fs from 'node:fs';
import path from 'node:path';
import { moduleSlug } from './catalog.js';
import { localeCode } from './config.js';
import { CliError } from './output.js';
import { digest, scope } from './push-index.js';
import { isObject, type Config } from './types.js';
import { atomicWrite, readText, resolveLinks } from './workspace.js';

export interface Download {
  slug: string;
  locale: string;
  target: string;
  hash: string;
  publishedKeys?: string[];
  pending?: { id: string; temp: string };
}

export function fileId(file: string) {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat?.isFile() ? stat.dev + ':' + stat.ino : undefined;
}

export function saveDownloads(file: string, entries: Download[]) {
  atomicWrite(file, JSON.stringify(entries) + '\n', 0o600);
}

// Draft and published pulls share ownership of the same output directory.
// The old array format remains valid without pending IDs or published keys.
export function inventory(config: Config) {
  const file = '.x-locale/pull-files-' + digest(JSON.stringify(scope(config))) + '.json';
  const leftovers: string[] = [];
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { file, downloads: [] as Download[], leftovers };
  const invalid = new CliError(5, 'Invalid pull inventory. Check ' + file);
  if (!stat.isFile()) throw invalid;
  let entries: unknown;
  try {
    entries = JSON.parse(readText(file));
  } catch {
    throw invalid;
  }
  if (!Array.isArray(entries)) throw invalid;
  const saved = new Map<string, Download>();
  for (const entry of entries) {
    if (!isObject(entry)) throw invalid;
    const { slug, locale, target, hash, publishedKeys, pending } = entry;
    if (
      typeof slug !== 'string' ||
      (slug !== '' && slug !== '_unassigned' && !moduleSlug(slug)) ||
      !localeCode(locale) ||
      typeof target !== 'string' ||
      typeof hash !== 'string' ||
      (publishedKeys !== undefined &&
        (!Array.isArray(publishedKeys) || !publishedKeys.every((key) => typeof key === 'string')))
    )
      throw invalid;
    if (pending !== undefined) {
      if (
        !isObject(pending) ||
        typeof pending.id !== 'string' ||
        typeof pending.temp !== 'string' ||
        !/^\.[a-f0-9-]{36}\.tmp$/.test(pending.temp)
      )
        throw invalid;
      // Rename preserves the staged file's identity. Do not claim an existing
      // user file when a pull stopped before replacing it, even if text matches.
      const dest = resolveLinks(path.join(config.output_dir, slug, locale + '.json'));
      const rel = path.relative(config.output_dir, dest);
      if (rel !== target || path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep))
        continue;
      if (fileId(dest) !== pending.id) {
        const temp = path.join(path.dirname(dest), pending.temp);
        if (fs.lstatSync(temp, { throwIfNoEntry: false })?.isFile() && fileId(temp) === pending.id)
          leftovers.push(temp);
        continue;
      }
    }
    saved.set(slug + '/' + locale, { slug, locale, target, hash, publishedKeys });
  }
  return { file, downloads: [...saved.values()], leftovers };
}
