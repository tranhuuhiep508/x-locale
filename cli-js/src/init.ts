import { isObject } from './types.js';
import { existsSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { stringify } from 'yaml';
import path from 'node:path';
import { children, moduleName } from './catalog.js';
import { spawnSync } from 'node:child_process';
import { CliError, interactive, line, result, success, warn, setSecret } from './output.js';
import { readConfig, defaults, localeCode, normalizeUrl, validateKey } from './config.js';
import { atomicWrite, configPath } from './workspace.js';
import { request } from './client.js';

interface InitOptions {
  apiKey?: string;
  apiUrl?: string;
  webUrl?: string;
  outputDir?: string;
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
  const wizard = interactive && Object.keys(opts).length === 0;
  const old = existsSync(configPath) ? readConfig() : {};
  const savedText = (key: string, fallback = '') => (typeof old[key] === 'string' ? old[key] : fallback);
  const oldUrl = normalizeUrl(savedText('api_url', defaults.api_url), 'API URL');
  const api_url = normalizeUrl(
    wizard ? await ask('API URL', oldUrl) : (opts.apiUrl ?? oldUrl),
    'API URL',
  );
  const sameServer = api_url === oldUrl;
  const oldWeb = sameServer ? savedText('web_url') : '';
  const web = opts.webUrl ?? oldWeb;
  const web_url = web.trim() ? normalizeUrl(web, 'Web URL') : '';
  const saved = sameServer ? savedText('api_key').trim() : '';
  const explicit = opts.apiKey?.trim() || saved;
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
  setSecret(api_key);
  line('Discovering project…');
  const project = await request({ api_url, api_key }, 'bootstrap', 'Bootstrap');
  if (!isObject(project) || !project.slug || typeof project.slug !== 'string')
    throw new CliError(4, 'Bootstrap failed: server did not return a project.');
  const base_language = project.base_language || 'en';
  const targets = project.target_languages ?? [];
  const layout = project.layout ?? 'flat';
  if (
    !localeCode(base_language) ||
    !Array.isArray(targets) ||
    !targets.every(localeCode) ||
    (layout !== 'flat' && layout !== 'modular')
  ) {
    throw new CliError(4, 'Bootstrap failed: invalid project languages or layout.');
  }
  const name = project.name || project.slug;
  success('Connected to ' + name);
  const output = savedText('output_dir', defaults.output_dir);
  const output_dir = wizard ? await ask('Output directory', output) : opts.outputDir?.trim() || output;
  if (existsSync(configPath) && !opts.yes) {
    if (!interactive) throw new Error(configPath + ' already exists. Re-run with --yes to update.');
    if (!/^y(es)?$/i.test(await ask(configPath + ' already exists. Update?', 'n')))
      throw new Error('Cancelled — existing config was not changed.');
  }
  const config: Record<string, unknown> = {
    ...old,
    api_url,
    output_dir,
    layout,
    base_language,
    manifest: old.manifest ?? true,
    project_slug: project.slug,
  };
  if (old.stage === 'public') warn('Saved stage removed. Use loc pull --publish in CI.');
  delete config.stage;
  delete config.locales;
  delete config.project_id;
  delete config.api_key;
  delete config.web_url;
  if (web_url) config.web_url = web_url;
  if (!fromEnv) config.api_key = api_key;
  const present = children(output_dir).some((entry) => {
    if (layout === 'flat') return entry.endsWith('.json') && entry !== 'manifest.json';
    return (
      moduleName(entry) &&
      statSync(path.join(output_dir, entry), { throwIfNoEntry: false })?.isDirectory() &&
      children(path.join(output_dir, entry)).some((n) => n.endsWith('.json'))
    );
  });
  atomicWrite(configPath, stringify(config, { version: '1.1', lineWidth: 0 }), 0o600);
  if (
    !fromEnv &&
    spawnSync('git', ['check-ignore', '-q', '--', configPath], { stdio: 'ignore' }).status !== 0
  )
    warn('A saved API key could be committed to Git. Ignore .x-locale/ or use X_LOCALE_API_KEY.');
  const next = present ? ['loc push --dry-run'] : ['loc pull --dry-run', 'loc pull'];
  Object.assign(result, {
    project: project.slug,
    layout,
    source: base_language,
    targets,
    output_dir,
    server: api_url,
    next,
  });
  success('Initialized ' + name + ' · ' + configPath);
  line(
    'Server ' +
      api_url +
      ' · ' +
      layout +
      '\nSource ' +
      base_language +
      ' · Targets ' +
      targets.filter((t) => t !== base_language).join(', ') +
      ' · Output ' +
      output_dir,
  );
  line('Next steps\n  ' + next.join('\n  '), 36);
}
