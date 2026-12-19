import { createInterface } from 'node:readline';
import type { Difference, SourceChange } from './comparison.js';
import { CliError, interactive, line, outcome, result, warn } from './output.js';

function show(change: Difference, prefix: string) {
  line(prefix + JSON.stringify(change.key));
  if (change.previous !== undefined) line('    Previous  ' + JSON.stringify(change.previous));
  line('    Remote    ' + JSON.stringify(change.remote));
  line('    Local     ' + JSON.stringify(change.local));
}

function parseSelection(input: string, size: number) {
  const picked = new Set<number>();
  if (!input || input === 's') return picked;
  for (const item of input.split(',')) {
    const match = /^([1-9]\d*)(?:-([1-9]\d*))?$/.exec(item.trim());
    if (!match) return;
    const first = Number(match[1]);
    const last = Number(match[2] ?? first);
    if (first > last || last > size) return;
    for (let i = first; i <= last; i++) picked.add(i);
  }
  return picked;
}

type Ask = (prompt: string) => Promise<string>;

async function pickGroup(
  label: string,
  items: Difference[],
  ask: Ask | undefined,
  selected: Set<string>,
  skipped: string[],
) {
  if (!items.length) return;
  line(label);
  items.forEach((d, i) => show(d, '  ' + (i + 1) + '. Overwrite '));
  while (true) {
    const reply = ask ? await ask('Select [a]ll, numbers (1,3-5), [s]kip or [q]uit [s] ') : 'a';
    if (reply === 'a') {
      for (const item of items) selected.add(item.key);
      return;
    }
    const picked = parseSelection(reply, items.length);
    if (!picked) {
      line('Invalid selection. Choose numbers from 1 to ' + items.length + '.');
      continue;
    }
    items.forEach(({ key }, i) => {
      if (picked.has(i + 1)) selected.add(key);
      else skipped.push(key);
    });
    return;
  }
}

async function resolveConflict(change: Difference, ask?: Ask) {
  show(change, 'Conflict: ');
  if (!ask) return true;
  while (true) {
    const reply = await ask('Resolve with [l]ocal, [s]kip or [q]uit [s] ');
    if (reply === 'l') return true;
    if (!reply || reply === 's') return false;
  }
}

const cancelled = 'Upload cancelled. No draft changes were sent.';
const keys = (changes: Difference[]) => changes.map((change) => change.key);

export async function selectUpload(changes: Difference[], matched: number, dryRun: boolean) {
  const group = (kind: SourceChange) => changes.filter((d) => d.classification === kind);
  const creates = keys(group('new'));
  const edits = group('local_changed');
  const unverified = group('unverified');
  const conflicts = group('conflict');
  const remoteOnly = keys(group('remote_changed'));
  const removed = keys(group('local_deleted'));
  const deletionConflicts = keys(group('local_deleted').filter((d) => d.kind === 'conflict'));
  const orphans = keys(changes.filter((d) => d.local === undefined));
  const blocked = [...group('pending_remove'), ...group('tombstone'), ...group('remote_deleted')];
  const selected = new Set<string>(creates);
  const skipped: string[] = [];
  const deferred = [...deletionConflicts];
  const review = [...edits, ...unverified, ...conflicts];
  const analysis = {
    new: creates.length,
    local_changed: edits.length,
    unverified: unverified.length,
    remote_changed: remoteOnly.length,
    local_deleted: removed.length,
    conflicts: conflicts.length + deletionConflicts.length,
    blocked: blocked.length,
    unchanged: matched,
  };
  result.analysis = analysis;
  result.classifications = changes.map(({ key, classification }) => ({ key, classification }));
  if (review.length) result.overwrites = review;
  line(
    'Draft comparison · ' +
      creates.length +
      ' new · ' +
      edits.length +
      ' local changes · ' +
      unverified.length +
      ' unverified · ' +
      remoteOnly.length +
      ' remote changes · ' +
      removed.length +
      ' removed locally · ' +
      analysis.conflicts +
      ' conflicts · ' +
      blocked.length +
      ' blocked · ' +
      matched +
      ' unchanged',
  );
  for (const [kind, label] of [
    ['pending_remove', 'Pending remove'],
    ['tombstone', 'Tombstones'],
    ['remote_deleted', 'Missing on draft'],
  ] as const) {
    const affected = group(kind);
    if (affected.length) warn(label + ': ' + affected.map((d) => JSON.stringify(d.key)).join(', '));
  }
  if (blocked.length)
    warn('Blocked keys will stay untouched. Restore them in x-locale or remove them locally.');
  if (remoteOnly.length) {
    line('Preserving remote changes · ' + remoteOnly.map((k) => JSON.stringify(k)).join(', '));
    line('Review with loc pull --stage draft --dry-run.');
  }

  const lists = {
    selected: [] as string[],
    skipped,
    deferred,
    blocked: keys(blocked),
    remote_only: remoteOnly,
    removed_locally: removed,
    orphans,
    uploaded: [] as string[],
  };
  result.selection = lists;
  if (review.length && !dryRun && !interactive) {
    skipped.push(...keys(edits), ...keys(unverified));
    deferred.push(...keys(conflicts));
    throw new CliError(
      5,
      (conflicts.length ? 'Conflict. ' : '') +
        'Upload cancelled. Review with loc diff --stage draft and confirm in an interactive terminal.',
    );
  }

  const rl =
    review.length && !dryRun
      ? createInterface({ input: process.stdin, terminal: false })
      : undefined;
  const replies = rl?.[Symbol.asyncIterator]();
  const ask: Ask | undefined =
    replies &&
    (async (prompt) => {
      process.stdout.write(prompt);
      const answer = await replies.next();
      if (answer.done) throw new CliError(5, cancelled);
      const value = answer.value.trim().toLowerCase();
      if (value === 'q') throw new CliError(5, cancelled);
      return value;
    });
  try {
    await pickGroup('Local changes', edits, ask, selected, skipped);
    await pickGroup(
      'Unverified differences (no trusted baseline)',
      unverified,
      ask,
      selected,
      skipped,
    );
    for (const change of conflicts) {
      if (await resolveConflict(change, ask)) selected.add(change.key);
      else deferred.push(change.key);
    }
    const updates = selected.size - creates.length;
    if (updates && ask) {
      line(
        'Selected · ' +
          creates.length +
          ' new · ' +
          updates +
          ' overwrites including ' +
          (analysis.conflicts - deferred.length) +
          ' conflicts · ' +
          skipped.length +
          ' skipped · ' +
          deferred.length +
          ' deferred · ' +
          blocked.length +
          ' blocked',
      );
      if (!/^y(es)?$/.test(await ask('Apply these changes to the remote draft? [y/N] ')))
        throw new CliError(5, cancelled);
    }
  } finally {
    rl?.close();
  }
  if (dryRun && review.length)
    line('Preview includes all eligible overwrites. Live uploads require review.');
  if (!dryRun) lists.selected = [...selected];
  if (skipped.length) line('Skipped local edits will be offered again on the next push.');
  if (deferred.length)
    warn('Deferred conflicts remain. Edit locally or review loc pull --stage draft --dry-run.');
  const unsafe = !!(blocked.length || deferred.length || (dryRun && conflicts.length));
  if (unsafe) outcome(5);
  const protectSource = !!(unsafe || skipped.length || removed.length);
  return { selected, lists, matched, unsafe, protectSource };
}

export type UploadSelection = Awaited<ReturnType<typeof selectUpload>>;
