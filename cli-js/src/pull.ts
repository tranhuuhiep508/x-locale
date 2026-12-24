import { CliError } from './output.js';
import type { Config, Snapshot, Strings, LocaleMaps, Manifest } from './types.js';
import { inventory, fileId, saveDownloads, type Download } from './downloads.js';
import fs from 'node:fs';
import path from 'node:path';
import { children, localeJson, moduleName, moduleSlug, source, compare } from './catalog.js';
import { comparator, type Difference } from './comparison.js';
import { digest, previous } from './push-index.js';
import { localeCode } from './config.js';
import { atomicWrite, stageWrite, resolveLinks, SymlinkLoopError } from './workspace.js';
import { sanitize } from './resolver.js';

const inspect = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

// A broken, unselected alias has no final target to protect from pruning.
// Keep the intermediate links and propagate any other inspection error.
function inspectAlias(file: string, retained: Set<string>) {
  try {
    return resolveLinks(file, retained);
  } catch (error) {
    if (!(error instanceof SymlinkLoopError)) throw error;
  }
}

function inside(root: string, target: string) {
  const rel = path.relative(root, target);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new CliError(5, 'Refusing to write outside ' + root + ': ' + target);
  }
  return target;
}

function checkFile(file: string) {
  const stat = inspect(file);
  if (stat && !stat.isFile() && !stat.isSymbolicLink())
    throw new CliError(5, 'Expected a locale file, got directory ' + file);
}

// Different spellings may name the same entry on case-insensitive filesystems.
function identity(file: string) {
  const stat = inspect(file);
  if (!stat) return file;
  const parent = fs.statSync(path.dirname(file));
  const name = path.basename(file);
  const folded = name.toLowerCase();
  const distinct =
    stat.nlink > 1 &&
    children(path.dirname(file)).filter((n) => n.toLowerCase() === folded).length > 1;
  return [parent.dev, parent.ino, stat.dev, stat.ino, distinct ? name : folded].join(':');
}

interface LocaleFile {
  file: string;
  locale: string;
  slug: string;
}
type Write = (LocaleFile & { strings: Strings }) | { file: string; manifest: Manifest };
type Prune = (LocaleFile & { priorHash?: string }) | { file: string };

export function planPull(config: Config, { data, state }: Snapshot) {
  const root = config.output_dir;
  const rootInfo = inspect(root);
  if (rootInfo && !rootInfo.isDirectory())
    throw new CliError(5, 'Expected an output directory, got file ' + root);
  const modular = data.layout === 'modular';
  const scope = state.locales;
  const prior = inventory(config);
  const retired = new Map<string, Download[]>();
  for (const entry of prior.downloads) {
    if (scope.includes(entry.locale)) continue;
    const group = retired.get(entry.slug) ?? [];
    group.push(entry);
    retired.set(entry.slug, group);
  }
  for (const code of scope) {
    if (!localeCode(code)) throw new CliError(5, 'Invalid locale code: ' + code);
  }
  const selected = new Map<string, string>();
  for (const code of scope) {
    const folded = code.toLowerCase();
    if (selected.has(folded))
      throw new CliError(
        5,
        'Locale filenames differ only by case: ' + selected.get(folded) + ' and ' + code + '.',
      );
    selected.set(folded, code);
  }
  const retained = new Set<string>();
  const writes: Write[] = [];
  const targets = new Set<string>();
  const candidates = new Map<string, Prune>();
  const directories = new Set<string>();
  const linkedDirectories = new Map<string, string>();

  function writeTarget(file: string) {
    const target = inside(root, resolveLinks(file, retained));
    checkFile(target);
    const id = identity(target);
    if (targets.has(id))
      throw new CliError(5, 'Locale files and manifest must resolve to distinct paths');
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
    for (const { locale, target, hash } of retired.get(slug) ?? []) {
      const file = path.join(dir, locale + '.json');
      const stat = inspect(file);
      if (!stat) continue;
      if (path.relative(root, file) !== target || stat.isSymbolicLink())
        throw new CliError(5, 'Check linked file for removed language before pulling: ' + file);
      candidates.set(identity(file), { file, locale, slug, priorHash: hash });
    }
  }

  function registerLink(target: string, slug: string) {
    inside(root, target);
    if (target === root)
      throw new CliError(5, 'Module directory points to the output root: ' + slug);
    // Never claim an existing directory through a link the OS cannot follow.
    const dir = path.join(root, slug);
    if (inspect(target) && !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory())
      throw new CliError(5, 'Cannot access linked module directory: ' + dir);
    const other = linkedDirectories.get(target);
    if (other)
      throw new CliError(
        5,
        'Module links must resolve to distinct directories: ' + other + ', ' + slug,
      );
    linkedDirectories.set(target, slug);
    retained.add(target);
  }

  if (!scope.length)
    return { root, modular, writes, prune: [] as Prune[], baseTouched: false, retained, prior };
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
    const unassigned = path.join(root, '_unassigned');
    if (inspect(unassigned)?.isSymbolicLink())
      registerLink(resolveLinks(unassigned, retained), '_unassigned');
    else own(unassigned, '_unassigned');
    for (const slug of children(root)) {
      if (!moduleName(slug)) continue;
      const dir = path.join(root, slug);
      const stat = inspect(dir);
      // Non-module folders may contain aliases we must protect, but their
      // files never become candidates for deletion.
      if (stat?.isDirectory()) {
        if (moduleSlug(slug)) own(dir, slug);
        else directories.add(dir);
      } else if (stat?.isSymbolicLink() && !path.extname(slug)) {
        const linked = inspectAlias(dir, retained);
        if (!linked || !inspect(linked)?.isDirectory()) continue;
        if (moduleSlug(slug)) registerLink(linked, slug);
        else directories.add(linked);
      }
    }
    // Unpublished modules disappear from the export. Associate stale files
    // with the link's slug even when the backing folder is also visible.
    for (const [target, slug] of linkedDirectories) own(target, slug);
  } else {
    planMaps('', data.maps);
    own(root, '');
  }

  for (const file of retained) candidates.delete(identity(file));
  if (candidates.size) {
    for (const dir of directories) {
      for (const name of children(dir)) {
        if (!/\.json$/i.test(name)) continue;
        const file = path.join(dir, name);
        if (inspect(file)?.isSymbolicLink() && !candidates.has(identity(file))) {
          const target = inspectAlias(file, retained);
          if (target) retained.add(target);
        }
      }
    }
    for (const file of retained) {
      const id = identity(file);
      const item = candidates.get(id);
      if (item && 'priorHash' in item)
        throw new CliError(5, 'Another link still uses the removed language file: ' + item.file);
      candidates.delete(id);
    }
  }
  const prune = [...candidates.values()];
  for (const { file } of prune) checkFile(file);
  const baseTouched = [...writes, ...prune].some(
    (item) => 'locale' in item && item.locale === config.base_language,
  );
  return { root, modular, writes, prune, baseTouched, retained, prior };
}

type Plan = ReturnType<typeof planPull>;

// Compare raw content, including files that cannot be parsed. A confirmation
// applies only to the files the user actually reviewed.
export function fingerprints(plan: Plan) {
  const versions = new Map<string, string | undefined>();
  for (const { file } of [...plan.writes, ...plan.prune]) {
    const stat = inspect(file);
    const version = stat?.isSymbolicLink()
      ? 'link:' + fs.readlinkSync(file)
      : stat
        ? digest(fs.readFileSync(file))
        : undefined;
    versions.set(file, version);
  }
  return versions;
}

export function checkUnchanged(
  before: ReturnType<typeof fingerprints>,
  after: ReturnType<typeof fingerprints>,
) {
  for (const [file, version] of after) {
    if (before.get(file) !== version)
      throw new CliError(5, 'Local file changed since preview. Retry after checking ' + file);
  }
}

export interface FileChange {
  file: string;
  action: 'create' | 'update' | 'delete' | 'rewrite';
  locale?: string;
  risks: string[];
  changes: Difference[];
}

export function preview(config: Config, snapshot: Snapshot, plan: Plan) {
  const checks = new Map<string, ReturnType<typeof comparator>>();
  const index = previous(config);
  const files: FileChange[] = [];
  function inspectChange(item: Write | Prune, deleting: boolean) {
    const { file } = item;
    const stat = inspect(file);
    const change: FileChange = {
      file: path.relative(plan.root, file),
      action: deleting ? 'delete' : stat ? 'update' : 'create',
      risks: [],
      changes: [],
    };
    files.push(change);
    if (!('locale' in item)) {
      if (stat) {
        try {
          const old = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (
            !Array.isArray(old.modules) ||
            !Array.isArray(old.locales) ||
            typeof old.base_language !== 'string'
          )
            throw new Error();
          if ('manifest' in item && JSON.stringify(old) === JSON.stringify(item.manifest))
            change.action = 'rewrite';
        } catch {
          change.risks.push('Unrecognized manifest');
        }
      }
      return;
    }
    const { locale, slug } = item;
    change.locale = locale;
    const strings: Strings = 'strings' in item ? item.strings : {};
    let before: Strings = {};
    if (stat) {
      if (config.stage === 'public' && locale === config.base_language)
        change.risks.push('Public snapshot will replace existing source');
      if (stat.isSymbolicLink()) change.risks.push('Remove symbolic link');
      else {
        try {
          before = source(file);
          // A deleted local key has no diff when the entire locale disappears.
          if ('priorHash' in item && item.priorHash !== digest(localeJson(before)))
            change.risks.push('Local edits in removed language');
        } catch {
          change.risks.push('Malformed or unreadable locale file');
        }
      }
    }
    if (!checks.has(locale))
      checks.set(locale, comparator(config, snapshot.state, locale, index, true));
    const check = checks.get(locale)!;
    for (const key of [...new Set([...Object.keys(before), ...Object.keys(strings)])].sort(
      compare,
    )) {
      const local = Object.hasOwn(before, key) ? before[key] : undefined;
      const remote = Object.hasOwn(strings, key) ? strings[key] : undefined;
      const diff = check(slug ? slug + '/' + key : key, local, remote);
      if (!diff) continue;
      change.changes.push(diff);
      if (diff.kind !== 'pull' && stat)
        change.risks.push(
          (diff.kind === 'conflict' ? 'Conflict' : 'Local edit or unverified value') +
            ' — ' +
            sanitize(diff.key),
        );
    }
    if (stat && !deleting && !change.changes.length && !change.risks.length)
      change.action = 'rewrite';
  }
  for (const item of plan.writes) inspectChange(item, false);
  for (const item of plan.prune) inspectChange(item, true);
  return files;
}

export function applyPull(config: Config, { root, modular, writes, prune, retained, prior }: Plan) {
  if (!writes.length && !prune.length && !prior.downloads.length && !prior.leftovers.length) return;
  for (const temp of prior.leftovers) fs.rmSync(temp, { force: true });
  const downloads: Download[] = [];
  const staged = new Map<string, string>();
  const pending: Download[] = [];
  try {
    for (const item of writes) {
      if ('manifest' in item) continue;
      const text = localeJson(item.strings);
      const temp = stageWrite(item.file, text);
      staged.set(item.file, temp);
      const { file, slug, locale, strings } = item;
      const download: Download = {
        slug,
        locale,
        target: path.relative(root, file),
        hash: digest(text),
      };
      if (config.stage === 'public' && locale === config.base_language) {
        download.publishedKeys = Object.keys(strings).map((key) =>
          digest(slug ? slug + '/' + key : key),
        );
      }
      downloads.push(download);
      const pendingId = fileId(temp);
      if (!pendingId) throw new CliError(5, 'Missing staged locale file for ' + file);
      pending.push({ ...download, pending: { id: pendingId, temp: path.basename(temp) } });
    }
    // Keep prior ownership until every write and deletion has completed.
    // Recovery only accepts pending entries actually renamed into place.
    saveDownloads(prior.file, [...prior.downloads, ...pending]);
    for (const [file, temp] of staged) fs.renameSync(temp, file);
    for (const item of writes) {
      if ('manifest' in item) atomicWrite(item.file, JSON.stringify(item.manifest, null, 2) + '\n');
    }
    for (const { file } of prune) fs.unlinkSync(file);
    saveDownloads(prior.file, downloads);
  } finally {
    for (const temp of staged.values()) fs.rmSync(temp, { force: true });
  }
  if (modular) {
    for (const dir of new Set(prune.map((item) => path.dirname(item.file)))) {
      if (dir === root || retained.has(dir)) continue;
      try {
        fs.rmdirSync(dir);
      } catch {
        /* Leave non-empty or protected folders alone. */
      }
    }
  }
}
