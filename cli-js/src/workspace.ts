import { CliError } from './output.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const configPath = '.x-locale/config.yaml';

export class SymlinkLoopError extends CliError {
  constructor(text: string) {
    super(5, text);
  }
}

// Resolve even dangling links, retaining intermediate entries needed by aliases.
// Walk ".." only after following earlier links, just as the filesystem does.
export function resolveLinks(file: string, retained = new Set<string>()) {
  let current = path.parse(file).root || process.cwd();
  const parts = file.split(path.sep);
  let hops = 0;
  while (parts.length) {
    const name = parts.shift();
    if (!name || name === '.') continue;
    if (name === '..') {
      // The OS must traverse this directory before it can follow "..".
      // A dangling link must never grant access to a different, existing path.
      if (hops && !fs.lstatSync(current, { throwIfNoEntry: false })?.isDirectory())
        throw new CliError(5, 'Cannot traverse missing directory in symbolic link: ' + current);
      retained.add(current);
      current = path.dirname(current);
      continue;
    }
    const entry = path.join(current, name);
    const info = fs.lstatSync(entry, { throwIfNoEntry: false });
    if (info?.isSymbolicLink()) {
      if (++hops > 40) throw new SymlinkLoopError('Too many symbolic links in ' + file);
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

export const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

export function readText(file: string, versions?: Map<string, string>) {
  const bytes = fs.readFileSync(file);
  versions?.set(file, digest(bytes));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function atomicWrite(file: string, text: string, mode?: number) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, '.' + randomUUID() + '.tmp');
  const fd = fs.openSync(temp, 'wx', mode);
  try {
    try {
      fs.writeFileSync(fd, text);
      const previous = fs.lstatSync(file, { throwIfNoEntry: false });
      if (mode !== undefined) fs.fchmodSync(fd, mode);
      else if (previous?.isFile()) fs.fchmodSync(fd, previous.mode & 0o777);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// flock belongs to the open file description. A short-lived helper locks
// our inherited descriptor, and Node retains it through both phases of sync.
export async function withLock<T>(operation: () => Promise<T>): Promise<T> {
  const fd = fs.openSync('.x-locale/workspace.lock', 'a+');
  try {
    const [cmd, ...args] =
      process.platform === 'darwin'
        ? ['/usr/bin/perl', '-e', 'flock(STDIN, 6) or exit($!{EWOULDBLOCK} ? 1 : 2)']
        : ['/usr/bin/flock', '-n', '0'];
    const result = spawnSync(cmd, args, { stdio: [fd, 'ignore', 'pipe'] });
    if (result.error) throw new Error('Could not acquire workspace lock: ' + result.error.message);
    if (result.status === 1)
      throw new CliError(5, 'Another loc command is updating this workspace. Retry after it finishes.');
    if (result.status !== 0) throw new Error('Could not acquire workspace lock: ' + result.stderr);
    return await operation();
  } finally {
    fs.closeSync(fd);
  }
}
