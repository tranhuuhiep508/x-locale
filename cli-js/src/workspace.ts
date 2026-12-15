import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const configPath = '.x-locale/config.yaml';

export function readText(file: string) {
  return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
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
      throw new Error('Another loc command is updating this workspace. Retry after it finishes.');
    if (result.status !== 0) throw new Error('Could not acquire workspace lock: ' + result.stderr);
    return await operation();
  } finally {
    fs.closeSync(fd);
  }
}
