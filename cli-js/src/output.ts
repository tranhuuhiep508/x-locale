import { createInterface } from 'node:readline/promises';
import { isObject, message, type Config } from './types.js';

export class CliError extends Error {
  constructor(
    public code: number,
    text: string,
    public legacyCode = code === 2 ? 2 : 1,
  ) {
    super(text);
  }
}

const args = process.argv.slice(2);
export const json = args.includes('--json');
export const verbose = args.includes('--verbose');
export const quiet = args.includes('--quiet');
export const interactive = !json && !quiet && process.stdin.isTTY && process.stdout.isTTY;
const terminal = !json && !quiet && process.stdout.isTTY;
const color = terminal && !args.includes('--no-color') && process.env.NO_COLOR === undefined;
const detailed = json || args.includes('--detailed-exit-codes');
const warnings: string[] = [];
export const result: Record<string, unknown> = { warnings };
let secret = process.env.X_LOCALE_API_KEY?.trim();
export function setSecret(key: string) {
  secret = key;
}
export function context(config: Config) {
  secret = config.api_key;
  Object.assign(result, {
    project: config.project,
    stage: config.stage,
    layout: config.layout,
    source: config.base_language,
  });
}
export function redact(value: string) {
  return secret ? value.replaceAll(secret, '[redacted]') : value;
}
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
function paint(text: string, code: number) {
  return color ? '\x1b[' + code + 'm' + text + '\x1b[0m' : text;
}
export function line(text: string, code = 0) {
  if (!json && !quiet) console.log(code ? paint(text, code) : text);
}
export function success(text: string) {
  line((terminal ? '✓ ' : '') + text, 32);
}
export function warn(text: string) {
  warnings.push(text);
  if (!json) console.error(paint('Warning: ' + text, 33));
}

export function outcome(code: number) {
  process.exitCode = detailed ? code : code === 2 ? 2 : code ? 1 : 0;
}
export function fail(error: unknown) {
  const status = isObject(error) ? error.status : undefined;
  const code =
    error instanceof CliError
      ? error.code
      : status === 401 || status === 403
        ? 3
        : status === 409
          ? 5
          : typeof status === 'number'
            ? 4
            : 3;
  const text = redact(message(error));
  result.error = { code, message: text };
  if (!json) console.error(paint((terminal ? '✖ ' : '') + text, 31));
  if (!detailed && error instanceof CliError) process.exitCode = error.legacyCode;
  else outcome(code);
}

export async function consent(reason: string, force?: boolean) {
  if (force) return;
  if (interactive) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (/^y(es)?$/i.test((await rl.question(reason + '\nContinue? [y/N] ')).trim())) return;
    } finally {
      rl.close();
    }
  }
  throw new CliError(5, reason + '\nReview with --dry-run or use --force to accept this overwrite.');
}

export function progress(label: string) {
  if (!terminal || !process.stderr.isTTY) return { update(_label: string) {}, stop() {} };
  const start = performance.now();
  const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
  let frame = 0;
  function show() {
    process.stderr.write(
      '\r\x1b[2K' +
        frames[frame++ % frames.length] +
        ' ' +
        label +
        ' ' +
        Math.floor((performance.now() - start) / 1000) +
        's',
    );
  }
  const timer = setInterval(show, 100);
  return {
    update(text: string) {
      label = text;
    },
    stop() {
      clearInterval(timer);
      process.stderr.write('\r\x1b[2K');
    },
  };
}
