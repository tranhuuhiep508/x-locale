import fs from 'node:fs';
import path from 'node:path';
import {
  isObject,
  message,
  type Config,
  type Strings,
  type Values,
  type Catalog,
  type CatalogExport,
} from './types.js';
import { readText } from './workspace.js';

// Match Python's Unicode code-point ordering, including non-BMP characters.
export function compare(a: string, b: string) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a.charCodeAt(i) !== b.charCodeAt(i)) return a.codePointAt(i)! - b.codePointAt(i)!;
  }
  return a.length - b.length;
}

export function localeJson(strings: Strings) {
  // JSON.stringify(object) would move integer-like keys ahead of other keys.
  const lines = Object.keys(strings)
    .sort(compare)
    .map((key) => '  ' + JSON.stringify(key) + ': ' + JSON.stringify(strings[key]));
  return lines.length ? '{\n' + lines.join(',\n') + '\n}\n' : '{}\n';
}

function parseFile(file: string): unknown {
  let text;
  try {
    text = readText(file);
  } catch (error) {
    throw new Error('Could not read JSON in ' + file + ': ' + message(error));
  }
  // Match an entire quoted string first so commas inside it are never stripped.
  const cleaned = text.replace(/"(?:[^"\\]|\\.)*"|,(?=[ \t\r\n]*[}\]])/g, (match) =>
    match === ',' ? ' ' : match,
  );
  try {
    return JSON.parse(cleaned);
  } catch (error) {
    throw new Error('Invalid JSON in ' + file + ': ' + message(error));
  }
}

export function oldStrings(file: string): Strings {
  try {
    if (!fs.lstatSync(file).isFile()) return {};
    const raw = parseFile(file);
    if (isObject(raw))
      return Object.fromEntries(
        Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      );
  } catch {
    /* A pull can replace a malformed local file. */
  }
  return {};
}

function source(file: string): Strings {
  const data = parseFile(file);
  if (!isObject(data)) throw new Error('Locale JSON in ' + file + ' must be a top-level object');
  const strings: Strings = Object.create(null);
  for (const [key, value] of Object.entries(data)) {
    if (typeof value !== 'string')
      throw new Error(
        'Invalid locale file ' +
          file +
          ': Locale JSON requires string values for key ' +
          JSON.stringify(key),
      );
    if ([...key].length > 512)
      throw new Error(
        'Invalid locale file ' + file + ': key ' + key.slice(0, 40) + '… must be at most 512 characters',
      );
    strings[key] = value;
  }
  return strings;
}

export function children(dir: string) {
  try {
    return fs.readdirSync(dir).sort(compare);
  } catch (error) {
    if (isObject(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return [];
    throw error;
  }
}

export const moduleName = (name: string) => !/^[_.]/.test(name) && name.toLowerCase() !== 'manifest.json';

export function localCatalog(config: Config, forPush = false): Catalog {
  const { layout, output_dir: dir, base_language: base } = config;
  const modules: Catalog = new Map();
  if (layout === 'flat') {
    const file = path.join(dir, base + '.json');
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat && forPush) throw new Error('File not found: ' + file);
    if (stat && !stat.isFile()) throw new Error('Expected a JSON file, got ' + file);
    modules.set('', stat ? source(file) : {});
  } else {
    for (const slug of children(dir)) {
      if (!moduleName(slug) && (forPush || slug !== '_unassigned')) continue;
      const folder = path.join(dir, slug);
      if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) continue;
      const file = path.join(folder, base + '.json');
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile()) throw new Error('Expected a JSON file, got ' + file);
      if ([...slug].length > 128)
        throw new Error('module slug in ' + folder + ' must be at most 128 characters');
      modules.set(slug, source(file));
    }
    if (forPush && !modules.size)
      throw new Error(
        'No module directories with ' +
          base +
          '.json found in ' +
          dir +
          '. Create at least one module directory or switch to flat layout.',
      );
  }
  return modules;
}

export function remoteCatalog(config: Config, data: CatalogExport, includeUnassigned = true): Catalog {
  const base = config.base_language;
  if (data.layout === 'flat') return new Map([['', data.maps[base]]]);
  const modules = new Map(Object.entries(data.modules).map(([slug, maps]) => [slug, maps[base]]));
  if (includeUnassigned) modules.set('_unassigned', data.unassigned[base]);
  return modules;
}

export function flatten(modules: Catalog): Values {
  const values: Values = new Map();
  for (const [slug, strings] of modules) {
    for (const [key, text] of Object.entries(strings)) values.set(slug ? slug + '/' + key : key, text);
  }
  return values;
}
