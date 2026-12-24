import { emitKeypressEvents, type Key } from 'node:readline';
import type { Difference } from './comparison.js';
import { CliError } from './output.js';

type Choice = 'Local' | 'Remote';

// Escape control and bidi sequences in server-provided text before terminal output.
export function sanitize(text: string) {
  return text.replace(
    /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}

export function display(text?: string) {
  if (text === undefined) return '(missing)';
  return sanitize(JSON.stringify(text));
}

// Reserve two columns for non-ASCII characters so wide glyphs cannot
// scroll the action bar off screen. Never split a surrogate pair.
function wrap(text: string, width: number) {
  const rows: string[] = [];
  let row = '';
  let used = 0;
  for (const c of text) {
    const size = c.charCodeAt(0) < 128 ? 1 : 2;
    if (used + size > width) {
      rows.push(row);
      row = '';
      used = 0;
    }
    row += c;
    used += size;
  }
  rows.push(row);
  return rows;
}

export async function resolveConflicts(conflicts: Difference[], created: number, updated: number) {
  const input = process.stdin;
  const output = process.stdout;
  const selected = new Set<number>();
  const decisions = new Map<number, Choice>();
  const menu = ['Confirm and push', 'Back to conflicts', 'Cancel'];
  let focus = 0;
  let scroll = 0;
  let confirmation = -1;
  let hint = '';

  function render() {
    const width = Math.max(12, (output.columns || 80) - 1);
    const height = Math.max(8, (output.rows || 24) - 1);
    const lines: string[] = [];
    if (confirmation >= 0) {
      const remoteChoices = conflicts.filter((_, i) => decisions.get(i) === 'Remote');
      const remote = remoteChoices.length;
      const removed = remoteChoices.filter((c) => c.remote === undefined).length;
      const updatedLocal = remote - removed;
      const local = conflicts.length - remote;
      lines.push(
        'Review choices',
        created + ' new · ' + updated + ' updated',
        'Keep local: ' + local + '   Keep remote: ' + remote,
        'Upload ' +
          (created + updated + local) +
          ' · Update locally ' +
          updatedLocal +
          (removed ? ' · Remove locally ' + removed : ''),
        ...menu.map((label, i) => (i === confirmation ? '> ' : '  ') + label),
      );
    } else {
      const item = conflicts[focus];
      const details = [
        'Key      ' + display(item.key),
        'Previous ' + display(item.previous),
        'Local    ' + display(item.local),
        'Remote   ' +
          (item.remote === undefined ? '(missing: remove local key)' : display(item.remote)),
      ].flatMap((row) => wrap(row, width));
      const size = Math.min(conflicts.length, Math.max(1, Math.floor((height - 4) / 2)));
      const first = Math.max(0, Math.min(focus - Math.floor(size / 2), conflicts.length - size));
      lines.push(
        'Resolve conflicts   ' +
          decisions.size +
          '/' +
          conflicts.length +
          ' resolved   ' +
          selected.size +
          ' selected',
      );
      for (let i = first; i < first + size; i++) {
        const prefix = (i === focus ? '> ' : '  ') + (selected.has(i) ? '[x] ' : '[ ] ');
        const label = display(conflicts[i].key);
        lines.push(prefix + (decisions.get(i) ?? 'Pending').padEnd(9) + label);
      }
      const space = height - lines.length - 3;
      scroll = Math.max(0, Math.min(scroll, details.length - space));
      lines.push(...details.slice(scroll, scroll + space));
      lines.push(
        hint || (details.length > space ? 'PgUp/PgDn Scroll text' : ''),
        'Up/Down Navigate   Space Select   A Toggle all   Esc Cancel',
        'L Keep local   R Keep remote   Enter Review',
      );
    }
    output.write('\x1b[H\x1b[2J' + lines.map((row) => wrap(row, width)[0]).join('\r\n'));
  }

  const wasRaw = input.isRaw;
  const wasPaused = input.isPaused();
  emitKeypressEvents(input);
  let cancel: () => void;
  let onKey: (text: string, key: Key) => void;
  try {
    return await new Promise<Difference[]>((resolve, reject) => {
      let done = false;
      cancel = () => {
        done = true;
        reject(new CliError(5, 'Push cancelled. No changes applied.'));
      };
      onKey = (_, key) => {
        if (done) return;
        const name = key.name;
        // readline can combine Esc followed by Enter into one Meta+Return.
        if (key.meta || name === 'escape' || (key.ctrl && (name === 'c' || name === 'd')))
          return cancel();
        if (key.ctrl) return;
        const enter = !key.shift && (name === 'return' || name === 'enter');
        hint = '';
        if (confirmation >= 0) {
          if (name === 'up') confirmation = (confirmation + menu.length - 1) % menu.length;
          if (name === 'down') confirmation = (confirmation + 1) % menu.length;
          if (enter) {
            if (confirmation === 2) return cancel();
            if (confirmation === 0) {
              done = true;
              resolve(conflicts.filter((_, i) => decisions.get(i) === 'Remote'));
              return;
            }
            confirmation = -1;
          }
        } else if (name === 'pageup' || name === 'pagedown') {
          scroll += name === 'pageup' ? -1 : 1;
        } else if (name === 'up' || name === 'down') {
          focus = Math.min(conflicts.length - 1, Math.max(0, focus + (name === 'up' ? -1 : 1)));
          scroll = 0;
        } else if (name === 'space') {
          if (selected.has(focus)) selected.delete(focus);
          else selected.add(focus);
        } else if (name === 'a') {
          if (selected.size === conflicts.length) selected.clear();
          else conflicts.forEach((_, i) => selected.add(i));
        } else if (name === 'l' || name === 'r') {
          if (!selected.size) selected.add(focus);
          for (const i of selected) decisions.set(i, name === 'l' ? 'Local' : 'Remote');
          selected.clear();
          for (let step = 1; step <= conflicts.length; step++) {
            const next = (focus + step) % conflicts.length;
            if (!decisions.has(next)) {
              focus = next;
              break;
            }
          }
          scroll = 0;
        } else if (enter) {
          if (decisions.size === conflicts.length) confirmation = 0;
          else hint = 'Resolve every conflict before submitting.';
        }
        if (!done) render();
      };
      input.setRawMode?.(true);
      input.on('keypress', onKey);
      input.once('end', cancel);
      input.once('error', cancel);
      process.once('SIGINT', cancel);
      process.once('SIGTERM', cancel);
      output.on('resize', render);
      output.write('\x1b[?1049h\x1b[?25l');
      render();
      input.resume();
    });
  } finally {
    input.off('keypress', onKey!);
    input.off('end', cancel!);
    input.off('error', cancel!);
    process.off('SIGINT', cancel!);
    process.off('SIGTERM', cancel!);
    output.off('resize', render);
    input.setRawMode?.(!!wasRaw);
    if (wasPaused || !input.listenerCount('keypress')) input.pause();
    output.write('\x1b[?25h\x1b[?1049l');
  }
}
