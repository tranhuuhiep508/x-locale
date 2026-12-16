import { isObject, type Overrides } from './types.js';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { stringify } from 'yaml';
import { defaults, localeCode, normalizeUrl, validateKey } from './config.js';
import { atomicWrite, configPath } from './workspace.js';
import { request } from './client.js';

interface InitOptions extends Omit<Overrides, 'locales'> {
  apiKey?: string;
  apiUrl?: string;
  webUrl?: string;
  baseLanguage?: string;
  yes?: boolean;
}

async function ask(label: string, fallback = '', secret = false) {
  const prompt = label + (fallback ? ' [' + fallback + ']' : '') + ': ';
  const output = secret
    ? new Writable({
        write(_chunk, _encoding, done) {
          done();
        },
      })
    : process.stdout;
  const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  if (secret) process.stdout.write(prompt);
  try {
    const answer = await rl.question(secret ? '' : prompt);
    return answer.trim() || fallback;
  } finally {
    rl.close();
    if (secret) console.log();
  }
}

export async function init(opts: InitOptions) {
  const wizard = process.stdin.isTTY && Object.keys(opts).length === 0;
  if (wizard) console.log('loc init — connect this directory to a project');
  const api = wizard ? await ask('API URL', defaults.api_url) : (opts.apiUrl ?? defaults.api_url);
  const api_url = normalizeUrl(api, 'API URL');
  const web = wizard ? await ask('Web URL (optional)') : opts.webUrl;
  const web_url = web?.trim() ? normalizeUrl(web, 'Web URL') : '';
  const explicit = opts.apiKey?.trim();
  const fromEnv = !explicit && process.env.X_LOCALE_API_KEY?.trim();
  let api_key = explicit || fromEnv;
  while (wizard && !api_key) {
    api_key = await ask('API key', '', true);
    if (!api_key) console.error('API key cannot be empty.');
  }
  if (!api_key)
    throw new Error(
      'API key is required. Pass -k/--api-key, set X_LOCALE_API_KEY, or run `loc init` in a terminal.',
    );
  validateKey(api_key, fromEnv ? 'X_LOCALE_API_KEY' : 'API key');
  console.log('Discovering project…');
  const project = await request({ api_url, api_key }, 'bootstrap', 'Bootstrap');
  if (!isObject(project) || !project.slug || typeof project.slug !== 'string')
    throw new Error('Bootstrap failed: server did not return a project.');
  const base_language = project.base_language || 'en';
  const targets = project.target_languages ?? [];
  const layout = opts.layout ?? project.layout ?? 'flat';
  if (
    !localeCode(base_language) ||
    !Array.isArray(targets) ||
    !targets.every(localeCode) ||
    (layout !== 'flat' && layout !== 'modular')
  ) {
    throw new Error('Bootstrap failed: invalid project languages or layout.');
  }
  if (opts.baseLanguage != null && opts.baseLanguage !== base_language) {
    throw new Error(
      "Configured base language '" +
        opts.baseLanguage +
        "' does not match project base language '" +
        base_language +
        "'.",
    );
  }
  const locales = [...new Set([base_language, ...targets])];
  const name = project.name || project.slug;
  console.log(
    'Found: ' +
      name +
      '\n  slug: ' +
      project.slug +
      '\n  base: ' +
      base_language +
      '\n  locales: ' +
      locales.join(', ') +
      '\n  layout: ' +
      layout,
  );
  const output_dir = wizard
    ? await ask('Output directory', defaults.output_dir)
    : opts.outputDir?.trim() || defaults.output_dir;
  let stage: string = opts.stage ?? defaults.stage;
  if (wizard) {
    do {
      stage = (await ask('Pull stage', defaults.stage)).toLowerCase();
      if (!['draft', 'public'].includes(stage)) console.error('Stage must be draft, public.');
    } while (!['draft', 'public'].includes(stage));
  }
  if (existsSync(configPath) && !opts.yes) {
    if (!process.stdin.isTTY)
      throw new Error(configPath + ' already exists. Re-run with --yes to overwrite.');
    if (!/^y(es)?$/i.test(await ask(configPath + ' already exists. Overwrite?', 'n'))) {
      throw new Error('Cancelled — existing config was not changed.');
    }
  }
  const config = {
    api_url,
    ...(web_url && { web_url }),
    ...(!fromEnv && { api_key }),
    output_dir,
    layout,
    stage,
    base_language,
    locales,
    manifest: true,
    project_slug: project.slug,
  };
  atomicWrite(configPath, stringify(config, { version: '1.1', lineWidth: 0 }), 0o600);
  console.log('Initialized project=' + name + ' (' + project.slug + ')');
  console.log(
    '  Base: ' +
      base_language +
      ' · Locales: ' +
      locales.join(', ') +
      ' · Layout: ' +
      layout +
      ' · Stage: ' +
      stage,
  );
  console.log('Config saved to ' + configPath);
}
