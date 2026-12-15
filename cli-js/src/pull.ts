import type { Config, CatalogExport, Strings, LocaleMaps, Manifest } from './types.js';
import fs from 'node:fs';
import path from 'node:path';
import { children, localeJson, moduleName, oldStrings } from './catalog.js';
import { atomicWrite } from './workspace.js';

const inspect = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

// Resolve even dangling links, retaining intermediate entries needed by aliases.
// Walk ".." only after following earlier links, just as the filesystem does.
function resolveLinks(file: string, retained = new Set<string>()) {
  let current = path.parse(file).root;
  const parts = file.split(path.sep);
  let hops = 0;
  while (parts.length) {
    const name = parts.shift();
    if (!name || name === '.') continue;
    if (name === '..') {
      current = path.dirname(current);
      continue;
    }
    const entry = path.join(current, name);
    const info = inspect(entry);
    if (info?.isSymbolicLink()) {
      if (++hops > 40) throw new Error('Too many symbolic links in ' + file);
      retained.add(entry);
      const link = fs.readlinkSync(entry);
      if (path.isAbsolute(link)) current = path.parse(link).root;
      parts.unshift(...link.split(path.sep));
    } else {
      if (parts.length && info && !info.isDirectory())
        throw new Error('Expected a directory, got file ' + entry);
      current = entry;
    }
  }
  return current;
}

function inside(root: string, target: string) {
  const rel = path.relative(root, target);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error('Refusing to write outside ' + root + ': ' + target);
  }
  return target;
}

function checkFile(file: string) {
  const stat = inspect(file);
  if (stat && !stat.isFile() && !stat.isSymbolicLink())
    throw new Error('Expected a locale file, got directory ' + file);
}

// Different spellings may name the same entry on case-insensitive filesystems.
function identity(file: string) {
  const stat = inspect(file);
  if (!stat) return file;
  const parent = fs.statSync(path.dirname(file));
  const name = path.basename(file);
  const folded = name.toLowerCase();
  const distinct =
    stat.nlink > 1 && children(path.dirname(file)).filter((n) => n.toLowerCase() === folded).length > 1;
  return [parent.dev, parent.ino, stat.dev, stat.ino, distinct ? name : folded].join(':');
}

interface LocaleFile {
  file: string;
  locale: string;
  slug: string;
}
type Write = (LocaleFile & { strings: Strings }) | { file: string; manifest: Manifest };
type Prune = LocaleFile | { file: string };

export function planPull(config: Config, data: CatalogExport) {
  const root = resolveLinks(path.resolve(config.output_dir));
  const rootInfo = inspect(root);
  if (rootInfo && !rootInfo.isDirectory())
    throw new Error('Expected an output directory, got file ' + root);
  const modular = data.layout === 'modular';
  const available = modular ? data.manifest.locales : Object.keys(data.maps);
  const scope = [...new Set(config.locales.length ? config.locales : available)];
  for (const code of scope) {
    if (/[\\/\0]/.test(code)) throw new Error('Unsafe path segment: ' + code);
  }
  const retained = new Set<string>();
  const writes: Write[] = [];
  const targets = new Set<string>();
  const candidates = new Map<string, Prune>();
  const directories = new Set<string>();

  function writeTarget(file: string) {
    const target = inside(root, resolveLinks(file, retained));
    checkFile(target);
    const id = identity(target);
    if (targets.has(id)) throw new Error('Locale files and manifest must resolve to distinct paths');
    targets.add(id);
    retained.add(target);
    return target;
  }

  function planMaps(slug: string, maps: LocaleMaps) {
    for (const code of scope) {
      if (!Object.hasOwn(maps, code)) continue;
      writes.push({
        file: writeTarget(path.join(root, slug, code + '.json')),
        strings: maps[code],
        locale: code,
        slug,
      });
    }
  }

  function own(dir: string, slug: string) {
    directories.add(dir);
    for (const locale of scope) {
      const file = path.join(dir, locale + '.json');
      if (inspect(file)) candidates.set(identity(file), { file, locale, slug });
    }
  }

  if (modular) {
    for (const [slug, maps] of Object.entries(data.modules)) planMaps(slug, maps);
    if (
      scope.some(
        (code) => Object.hasOwn(data.unassigned, code) && Object.keys(data.unassigned[code]).length,
      )
    ) {
      planMaps('_unassigned', data.unassigned);
    }
    const manifest = path.join(root, 'manifest.json');
    if (config.manifest) writes.push({ file: writeTarget(manifest), manifest: data.manifest });
    else if (inspect(manifest)) candidates.set(identity(manifest), { file: manifest });
    own(inside(root, resolveLinks(path.join(root, '_unassigned'))), '_unassigned');
    for (const slug of children(root)) {
      if (!moduleName(slug)) continue;
      const dir = path.join(root, slug);
      if (inspect(dir)?.isDirectory()) own(dir, slug);
      else if (inspect(dir)?.isSymbolicLink() && !path.extname(slug)) {
        const linked = resolveLinks(dir, retained);
        if (inspect(linked)?.isDirectory()) directories.add(linked);
      }
    }
  } else {
    planMaps('', data.maps);
    own(root, '');
  }

  // Unselected locales may rely on an in-scope file, even via multiple links.
  for (const file of retained) candidates.delete(identity(file));
  if (candidates.size) {
    for (const dir of directories) {
      for (const name of children(dir)) {
        if (!/\.json$/i.test(name)) continue;
        const file = path.join(dir, name);
        if (inspect(file)?.isSymbolicLink() && !candidates.has(identity(file))) {
          retained.add(resolveLinks(file, retained));
        }
      }
    }
    for (const file of retained) candidates.delete(identity(file));
  }
  const prune = [...candidates.values()];
  for (const { file } of prune) checkFile(file);
  const baseTouched = [...writes, ...prune].some(
    (item) => 'locale' in item && item.locale === config.base_language,
  );
  return { root, modular, writes, prune, baseTouched };
}

interface FileChange extends LocaleFile {
  before: Strings;
  strings: Strings;
}

export interface PullReport {
  root: string;
  modular: boolean;
  writes: FileChange[];
  deleted: FileChange[];
}

export function applyPull({ root, modular, writes, prune }: ReturnType<typeof planPull>): PullReport {
  fs.mkdirSync(root, { recursive: true });
  const written: FileChange[] = [];
  const deleted: FileChange[] = [];
  for (const item of writes) {
    if ('manifest' in item) {
      atomicWrite(item.file, JSON.stringify(item.manifest, null, 2) + '\n');
    } else {
      written.push({ ...item, before: oldStrings(item.file) });
      atomicWrite(item.file, localeJson(item.strings));
    }
  }
  for (const item of prune) {
    if ('locale' in item) deleted.push({ ...item, before: oldStrings(item.file), strings: {} });
    fs.unlinkSync(item.file);
  }
  if (modular) {
    for (const name of children(root)) {
      const dir = path.join(root, name);
      if (!name.startsWith('.') && inspect(dir)?.isDirectory()) {
        try {
          fs.rmdirSync(dir);
        } catch {
          /* Leave non-empty or protected folders alone. */
        }
      }
    }
  }
  return { root, modular, writes: written, deleted };
}
