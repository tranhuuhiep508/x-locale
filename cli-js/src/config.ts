import { isObject, message, type Config, type Overrides } from './types.js';
import { CliError } from './output.js';
import { LineCounter, parseDocument, YAMLError } from 'yaml';
import { configPath, readText, resolveLinks } from './workspace.js';

export const defaults = {
  api_url: 'http://localhost:8000',
  output_dir: './locales',
  stage: 'draft',
} as const;

export const localeCode = (code: unknown): code is string =>
  typeof code === 'string' && /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i.test(code);

export function normalizeUrl(input: string, label: string) {
  const value = input.trim().replace(/\/+$/, '');
  const explicit = value.includes('://');
  try {
    if (!value || /[\x00-\x1f\x7f\\]/.test(value)) throw new Error();
    const url = new URL(explicit ? value : 'https://' + value);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      !url.hostname ||
      url.port === '0' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error();
    if (explicit) return value;
    const local = /^(localhost\.?|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname);
    return (local ? 'http://' : 'https://') + value;
  } catch {
    throw new Error(label + ' must be an HTTP or HTTPS URL with a host.');
  }
}

export function reviewBase(config: Config) {
  const web = config.web_url || process.env.XLOCALE_WEB_URL?.trim();
  try {
    return web ? normalizeUrl(web, 'web_url') : config.api_url.replace(/\/api$/, '');
  } catch {
    return null;
  }
}

export function validateKey(key: string, source: string) {
  if (/[^ -~]/.test(key)) throw new Error(source + ' must contain only printable ASCII characters.');
}

function locales(value: unknown, explicit: boolean): string[] {
  if (value == null) return [];
  const items = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(items) || items.some((v) => typeof v !== 'string')) {
    throw new Error('Invalid locales. Expected a list of strings.');
  }
  const codes = items.map((v) => v.trim()).filter(Boolean);
  for (const code of codes) {
    if (!localeCode(code)) throw new CliError(explicit ? 2 : 3, 'Invalid locale code: ' + code, 1);
  }
  return codes;
}

export function readConfig() {
  const lineCounter = new LineCounter();
  let data: unknown;
  try {
    const doc = parseDocument(readText(configPath), {
      version: '1.1',
      merge: true,
      prettyErrors: false,
      lineCounter,
      // Compare << as a string so duplicate merge keys fail like other keys.
      // Collection keys could otherwise be stringified and printed in warnings.
      stringKeys: true,
    });
    // Unknown tags may change the selected stage or contain secret text.
    const problem = doc.errors[0] ?? doc.warnings[0];
    if (problem) throw problem;
    data = doc.toJS();
  } catch (error) {
    if (isObject(error) && error.code === 'ENOENT')
      throw new Error('No config found. Run `loc init` first.');
    if (isObject(error) && (error.syscall || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA')) {
      throw new Error('Could not read config ' + configPath + ': ' + message(error));
    }
    const problem = error instanceof YAMLError ? error : undefined;
    const reason = problem?.code === 'DUPLICATE_KEY' ? 'Duplicate YAML key' : 'Invalid YAML';
    const pos = problem && lineCounter.linePos(problem.pos[0]);
    const location = pos ? ' (line ' + pos.line + ', column ' + pos.col + ')' : '';
    throw new Error(reason + ' in ' + configPath + location + '.');
  }
  if (!isObject(data)) throw new Error('Expected a YAML mapping in ' + configPath);
  return data;
}

export function loadConfig(options: Overrides): Config {
  if (options.locales !== undefined && !options.locales.split(',').some((code) => code.trim())) {
    throw new CliError(
      2,
      'No locales specified. Provide --locales en,ja or omit --locales to use your project configuration.',
    );
  }
  const data = readConfig();
  const text = (field: string, fallback = '') => {
    const value = data[field] ?? fallback;
    if (typeof value !== 'string') throw new Error('Invalid ' + field + '. Expected text.');
    return value || fallback;
  };
  const saved = text('api_key').trim();
  const api_key = saved || process.env.X_LOCALE_API_KEY?.trim() || '';
  validateKey(api_key, saved ? 'api_key' : 'X_LOCALE_API_KEY');
  const project = text('project_slug') || text('project_id');
  const base_language = text('base_language', 'en');
  if (!localeCode(base_language)) throw new Error('Invalid base_language. Expected a locale code.');
  const { manifest = false, layout = 'flat', stage = defaults.stage } = data;
  if (typeof manifest !== 'boolean')
    throw new Error('Invalid manifest. Expected a boolean (true or false).');
  if (layout !== 'flat' && layout !== 'modular')
    throw new Error('Invalid layout. Expected flat or modular.');
  if (stage !== 'draft' && stage !== 'public')
    throw new Error('Invalid stage. Expected draft or public.');
  const configured = [
    ...new Set(locales(options.locales ?? data.locales, options.locales !== undefined)),
  ];
  const output = text('output_dir', defaults.output_dir);
  const api_url = normalizeUrl(text('api_url', defaults.api_url), 'api_url');
  if (!project) throw new Error('project_slug missing from config. Run `loc init` first.');
  if (project === '.' || project === '..') throw new Error('Invalid project reference.');
  return {
    api_url,
    api_key,
    project,
    base_language,
    web_url: text('web_url').trim(),
    output_dir: resolveLinks(options.outputDir ?? output),
    locales: configured,
    stage: options.stage ?? stage,
    layout: options.layout ?? layout,
    manifest,
  };
}
