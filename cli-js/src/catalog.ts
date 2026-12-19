import fs from 'node:fs';
import path from 'node:path';
import { CliError } from './output.js';
import {
  isObject,
  message,
  type Config,
  type Strings,
  type Values,
  type Catalog,
  type CatalogExport,
} from './types.js';
import { configPath, digest, readText } from './workspace.js';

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

function parseFile(file: string, versions?: Values): unknown {
  let text;
  try {
    text = readText(file, versions);
  } catch (error) {
    throw new Error('Could not read JSON in ' + file + ': ' + message(error));
  }
  try {
    // Locale maps are flat. Scan whole strings so punctuation in translations is
    // untouched, and decode keys before JSON.parse can discard an earlier value.
    const keys = new Set<string>();
    const cleaned = text.replace(
      /("(?:[^"\\]|\\.)*")([ \t\r\n]*:)?|,(?=[ \t\r\n]*[}\]])/g,
      (match, token, colon) => {
        if (match === ',') return ' ';
        if (colon) {
          const key: string = JSON.parse(token);
          if (keys.has(key)) throw new Error('Duplicate JSON key ' + JSON.stringify(key));
          keys.add(key);
        }
        return match;
      },
    );
    return JSON.parse(cleaned);
  } catch (error) {
    throw new Error('Invalid JSON in ' + file + ': ' + message(error));
  }
}

export function source(file: string, versions?: Values): Strings {
  const data = parseFile(file, versions);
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

export const moduleName = (name: string) =>
  !/^[_.]/.test(name) && name.toLowerCase() !== 'manifest.json';

export const moduleSlug = (name: string) => /^[a-z][a-z0-9_-]{0,127}$/.test(name);

function localFiles(config: Config, forPush: boolean, base: string) {
  const { layout, output_dir: dir } = config;
  const files = new Map<string, string>();
  if (layout === 'flat') {
    const file = path.join(dir, base + '.json');
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat && forPush) throw new Error('File not found: ' + file);
    if (stat && !stat.isFile()) throw new Error('Expected a JSON file, got ' + file);
    if (stat) files.set('', file);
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
      if (slug !== '_unassigned' && !moduleSlug(slug))
        throw new Error(
          'Invalid module slug ' +
            JSON.stringify(slug) +
            '. Start with a lowercase letter and use only lowercase letters, digits, _ or -.',
        );
      files.set(slug, file);
    }
    if (forPush && !files.size)
      throw new Error(
        'No module directories with ' +
          base +
          '.json found in ' +
          dir +
          '. Create at least one module directory or switch to flat layout.',
      );
  }
  return files;
}

export function localCatalog(
  config: Config,
  forPush = false,
  base = config.base_language,
  versions?: Values,
): Catalog {
  const modules: Catalog = new Map();
  for (const [slug, file] of localFiles(config, forPush, base))
    modules.set(slug, source(file, versions));
  return modules;
}

// A checkout, editor or generator does not participate in the CLI workspace lock.
// Fingerprint the bytes we parsed, then check the file set and contents after all prompts.
export function reviewedCatalog(config: Config) {
  const versions: Values = new Map([[configPath, digest(fs.readFileSync(configPath))]]);
  const modules = localCatalog(config, true, config.base_language, versions);
  function checkSources() {
    try {
      const files = localFiles(config, true, config.base_language);
      if (files.size === modules.size && [configPath, ...files.values()].every(
        file => versions.get(file) === digest(fs.readFileSync(file))
      )) return;
    } catch {
      // Missing, unreadable and invalid source paths all invalidate approval.
    }
    throw new CliError(5, 'Local source files or configuration changed during review. Nothing was uploaded. Review again.');
  }
  return { modules, checkSources };
}

export function remoteCatalog(
  config: Config,
  data: CatalogExport,
  includeUnassigned = true,
  base = config.base_language,
): Catalog {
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
