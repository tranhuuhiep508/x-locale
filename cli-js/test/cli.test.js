import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  existsSync,
  rmSync,
  symlinkSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bin = process.env.LOC_TEST_BIN || fileURLToPath(new URL('../dist/loc.js', import.meta.url));
const execute = promisify(execFile);

async function workspace(t, layout = 'flat') {
  const cwd = mkdtempSync(join(tmpdir(), 'loc-test-'));
  const file = (name) => join(cwd, name);
  const read = (name) => readFileSync(file(name), 'utf8');
  const write = (name, text) => writeFileSync(file(name), text);
  const state = {
    base_language: 'en',
    locales: ['en', 'ja'],
    layout,
    pending_remove: [],
    tombstones: [],
  };
  const api = {
    state,
    calls: [],
    data: { en: { title: 'Hello' }, ja: { title: 'こんにちは' } },
    result: { created: 1, updated: 0, batch_id: 'batch', diff: { create: ['title'] } },
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const query = Object.fromEntries(url.searchParams);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    api.calls.push({
      path: url.pathname,
      query,
      headers: req.headers,
      body: raw && JSON.parse(raw),
    });
    const project = '/api/projects/demo/';
    let body;
    if (url.pathname === '/api/bootstrap')
      body = { slug: 'demo', layout, base_language: 'en', target_languages: ['ja'] };
    else if (url.pathname === project + 'sync-state') {
      if (api.syncCode) {
        res.statusCode = api.syncCode;
        body = api.syncResult ?? {};
      } else {
        body = { stage: query.stage, ...state };
        const wantKeys = query.include_keys === 'true';
        const wantPubOnly = query.include_published_only === 'true';
        if ((wantKeys || wantPubOnly) && !api.omitSyncKeys) {
          const extractKeys = (src) =>
            layout === 'flat'
              ? Object.keys(src?.[state.base_language] ?? {})
              : [
                  ...Object.entries(src?.modules ?? {}).flatMap(([slug, maps]) =>
                    Object.keys(maps?.[state.base_language] ?? {}).map((k) => slug + '/' + k),
                  ),
                  ...Object.keys(src?.unassigned?.[state.base_language] ?? {}).map(
                    (k) => '_unassigned/' + k,
                  ),
                ];
          const src = query.stage === 'public' && api.published ? api.published : api.data;
          const deleted = new Set([...state.pending_remove, ...state.tombstones]);
          const activeKeys = extractKeys(src)
            .filter((k) => !deleted.has(k))
            .sort();
          if (wantKeys) body.keys = activeKeys;
          const blocked = new Set([...activeKeys, ...deleted]);
          body.published_only =
            query.stage === 'draft' && api.published
              ? extractKeys(api.published)
                  .filter((k) => !blocked.has(k))
                  .sort()
              : [];
        }
      }
    } else if (url.pathname === project + 'export') {
      const data = query.stage === 'public' && api.published ? api.published : api.data;
      if (query.locale && !state.locales.includes(query.locale)) {
        res.statusCode = 400;
        body = { detail: 'Unknown locale' };
      } else if (!query.locale && layout === 'modular' && data.manifest && !data.manifest.locales)
        body = {
          unassigned: { en: {}, ja: {} },
          ...data,
          manifest: { locales: state.locales, base_language: 'en', ...data.manifest },
        };
      else if (!query.locale) body = data;
      else if (layout === 'flat') body = { [query.locale]: data[query.locale] };
      else {
        const select = (maps) => ({ [query.locale]: maps[query.locale] });
        body = {
          modules: Object.fromEntries(
            Object.entries(data.modules ?? {}).map(([k, v]) => [k, select(v)]),
          ),
          unassigned: select(data.unassigned ?? { en: {}, ja: {} }),
          manifest: {
            ...data.manifest,
            base_language: 'en',
            modules: data.manifest?.modules ?? [],
            locales: [query.locale],
          },
        };
      }
    } else if (url.pathname === project + 'strings/import') {
      api.onImport?.();
      if (
        !api.skipImport &&
        query.dry_run === 'false' &&
        !api.code &&
        !api.job &&
        api.result.dry_run === undefined &&
        typeof api.result.created === 'number'
      ) {
        const incoming = JSON.parse(raw);
        const createOnly = query.create_only === 'true';
        if (layout === 'flat' && incoming.strings) {
          for (const [k, v] of Object.entries(incoming.strings)) {
            if (!createOnly || !Object.hasOwn(api.data[state.base_language] ?? {}, k))
              Object.defineProperty(api.data[state.base_language], k, {
                value: v,
                enumerable: true,
                writable: true,
                configurable: true,
              });
          }
        } else if (layout === 'modular' && incoming.modules) {
          api.data.modules ??= {};
          for (const [slug, maps] of Object.entries(incoming.modules)) {
            api.data.modules[slug] ??= { [state.base_language]: {}, ja: {} };
            for (const [k, v] of Object.entries(maps[state.base_language] ?? {})) {
              if (!createOnly || !Object.hasOwn(api.data.modules[slug][state.base_language], k))
                Object.defineProperty(api.data.modules[slug][state.base_language], k, {
                  value: v,
                  enumerable: true,
                  writable: true,
                  configurable: true,
                });
            }
          }
        }
      }
      res.statusCode = api.code ?? 200;
      body = api.job ? { job_id: 'job' } : { dry_run: query.dry_run === 'true', ...api.result };
    } else if (url.pathname === '/api/jobs/job') body = api.job;
    else res.statusCode = 404;
    res.end(JSON.stringify(body || {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const env = { ...process.env, NO_PROXY: '*', no_proxy: '*', X_LOCALE_API_KEY: 'test-key' };
  async function run(code, ...args) {
    const result = await execute(process.execPath, [bin, ...args], {
      cwd,
      env,
      timeout: 10000,
    }).catch((error) => error);
    const output = result.stdout + result.stderr;
    assert.equal(result.code ?? 0, code, args.join(' ') + '\n' + output);
    return output;
  }
  await run(0, 'init', '-u', url, '-y');
  mkdirSync(file('locales'));
  return { api, run, file, read, write, env, url };
}

const config = '.x-locale/config.yaml';
const index = '.x-locale/push-index.json';
const pending = '.x-locale/push-index.pending';

for (const layout of ['flat', 'modular']) {
  test(layout + ' resolves symlinks before .. for reads, writes and sync scope', async (t) => {
    const { api, run, file, read, write, url } = await workspace(t, layout);
    const subdir = layout === 'flat' ? '' : 'home/';
    mkdirSync(file('shared/app'), { recursive: true });
    mkdirSync(file('shared/locales/' + subdir), { recursive: true });
    mkdirSync(file('locales/' + subdir), { recursive: true });
    symlinkSync('shared/app', file('app'));
    const source = 'shared/locales/' + subdir + 'en.json';
    const other = 'locales/' + subdir + 'en.json';
    write(source, '{"title":"Source"}');
    write(other, '{"title":"Unrelated"}');
    const dir = 'app/../locales';
    if (layout === 'modular') {
      api.data = {
        modules: { home: api.data },
        unassigned: { en: {}, ja: {} },
        manifest: { modules: ['home'], locales: ['en', 'ja'], base_language: 'en' },
      };
    }
    await run(0, 'push', '--output-dir', dir, '--overwrite', '--force');
    const body = api.calls.at(-1).body;
    assert.deepEqual(layout === 'flat' ? body.strings : body.modules.home.en, { title: 'Source' });
    assert.ok(!existsSync(file(index)));
    if (layout === 'flat') api.data.en.title = 'Hello';
    else api.data.modules.home.en.title = 'Hello';
    await run(0, 'init', '-u', url, '-o', dir, '-y');
    await run(0, 'pull');
    assert.equal(JSON.parse(read(source)).title, 'Hello');
    assert.equal(JSON.parse(read(other)).title, 'Unrelated');
    assert.match(await run(0, 'push'), /Nothing to push/);
    await run(0, 'push', '--dry-run', '--output-dir', file('app') + '/../locales');
  });
}

test('a fresh pull rejects case-only locale collisions before writing any files', async (t) => {
  const { api, run, file } = await workspace(t);
  api.state.locales = ['en', 'EN'];
  api.data = { en: { title: 'Original' }, EN: { title: '' } };
  const error = await run(1, 'pull', '--output-dir', 'fresh');
  assert.match(error, /differ only by case/);
  assert.match(error, /\ben\b/);
  assert.match(error, /\bEN\b/);
  assert.ok(!existsSync(file('fresh')));
  assert.ok(!existsSync(file(index)));
  assert.ok(!existsSync(file(pending)));
});

test('pruning tolerates unselected alias loops but rejects a loop on a write target', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  api.data = {
    modules: { auth: api.data },
    unassigned: { en: {}, ja: {} },
    manifest: { modules: ['auth'], locales: ['en', 'ja'], base_language: 'en' },
  };
  mkdirSync(file('locales/auth'));
  symlinkSync('loop', file('locales/auth/loop'));
  symlinkSync('loop/target.json', file('locales/auth/spare.json'));
  await run(0, 'pull');
  rmSync(file('locales/auth/ja.json'));
  symlinkSync('loop/target.json', file('locales/auth/ja.json'));

  assert.equal(JSON.parse(read('locales/auth/en.json')).title, 'Hello');
  api.data.modules.auth.en.title = 'Changed';
  assert.match(await run(1, 'pull'), /symbolic links/);
  assert.equal(JSON.parse(read('locales/auth/en.json')).title, 'Hello');
});

test('NO_PROXY honors IPv6 addresses and bracketed ports', async (t) => {
  const { api, run, env, url } = await workspace(t);
  let direct = 0;
  const origin = createServer((_req, res) => {
    direct++;
    res.end('{"slug":"demo","base_language":"en"}');
  });
  await new Promise((resolve, reject) => origin.once('error', reject).listen(0, '::1', resolve));
  t.after(() => origin.close());
  const port = origin.address().port;
  const init = () => run(0, 'init', '-u', 'http://[::1]:' + port, '-y');
  env.http_proxy = url;
  delete env.no_proxy;
  for (const entry of ['localhost,127.0.0.1,::1', '[::1]', '[::1]:' + port, '0:0:0:0:0:0:0:1']) {
    env.NO_PROXY = entry;
    await init();
    assert.equal(api.calls.length, 1, 'proxy received a request for ' + entry);
  }
  assert.equal(direct, 4);
  env.NO_PROXY = '[::1]:' + (port + 1);
  await init();
  assert.equal(api.calls.length, 2);
});

test('bootstrap, protected config, environment key and overwrite rules', async (t) => {
  const { api, file, read, run, url, write } = await workspace(t);
  assert.equal(api.calls[0].headers['x-api-key'], 'test-key');
  assert.equal(api.calls[0].headers['x-cli-version'], '0.3.0');
  assert.equal(api.calls[0].headers['user-agent'], 'x-locale-cli/0.3.0');
  assert.match(read(config), /project_slug: demo/);
  assert.doesNotMatch(read(config), /test-key|api_key/);
  assert.equal(statSync(file(config)).mode & 0o777, 0o600);
  assert.match(await run(1, 'init', '-u', url), /already exists/);
  assert.doesNotMatch(read(config), /stage:|locales:/);
  write(config, read(config) + 'manifest: false\n');
  assert.match(await run(1, 'pull'), /Duplicate YAML key/);

  await run(2, 'pull', '--stage', 'invalid');
});

test('additive-by-default push creates only new keys, skips existing and deleted keys, and never deletes orphans', async (t) => {
  const { api, run, file, write } = await workspace(t);
  write('locales/en.json', '{"title":"Changed locally","__proto__":"  ,}", "empty":"",}');
  api.result = {
    created: 2,
    updated: 0,
    batch_id: 'batch',
    diff: { create: ['__proto__', 'empty'] },
  };
  await run(0, 'push', '--dry-run');
  assert.equal(existsSync(file(index)), false);
  const dryCall = api.calls.at(-1);
  assert.equal(dryCall.body.strings.__proto__, '  ,}');
  assert.equal(dryCall.query.partial, 'true');
  assert.equal(dryCall.query.create_only, 'true');
  assert.ok(!Object.hasOwn(dryCall.body.strings, 'title'));
  assert.ok(api.calls.some((c) => c.path.endsWith('/sync-state') && c.query.include_keys === 'true'));
  assert.ok(!api.calls.some((c) => c.path.endsWith('/export')));

  const pushed = await run(0, 'push');
  assert.match(pushed, /Review: .*\/projects\/demo\/batches\/batch/);
  assert.match(pushed, /Skipped 1 existing/);
  assert.equal(api.data.en.title, 'Hello');
  assert.equal(existsSync(file(index)), false);

  await run(2, 'push', '--stage', 'public');
  const callsBeforeNoop = api.calls.length;
  assert.match(await run(0, 'push'), /Nothing to push/);
  assert.equal(api.calls.length, callsBeforeNoop + 1);
  assert.equal(api.calls.at(-1).query.stage, 'draft');
  assert.equal(api.calls.at(-1).query.include_keys, 'true');

  // Editing an existing key without --overwrite leaves remote untouched and reports orphans.
  write('locales/en.json', '{"title":"New"}');
  const skipped = await run(0, 'push');
  assert.match(skipped, /Nothing to push/);
  assert.match(skipped, /On x-locale, not in local files/);
  assert.equal(api.data.en.title, 'Hello');

  // Deleted/pending-remove keys are skipped with a warning while new keys still push.
  api.state.pending_remove = ['title'];
  api.state.tombstones = ['buried'];
  write('locales/en.json', '{"title":"Stale","buried":"Old","hotfix":"Fix"}');
  api.result = { created: 1, updated: 0, batch_id: 'batch', diff: { create: ['hotfix'] } };
  const legacyOut = await run(0, 'push');
  assert.match(legacyOut, /queued for deletion.*title/);
  assert.match(legacyOut, /removed on x-locale.*buried/);
  assert.deepEqual(api.calls.at(-1).body, { strings: { hotfix: 'Fix' }, base_language: 'en' });
  assert.equal(api.calls.at(-1).query.create_only, 'true');
});

test('async failure, timeout, and successful polling', async (t) => {
  const { api, run, file, env, write } = await workspace(t);
  api.data.en = {};
  write('locales/en.json', '{"title":"a"}');
  api.job = {
    status: 'failed',
    result: { error: { status_code: 409, detail: { message: 'rejected' } } },
  };
  assert.match(await run(1, 'push'), /rejected/);
  assert.ok(!existsSync(file(pending)));
  env.X_LOCALE_JOB_TIMEOUT = '0';
  api.job = { status: 'running' };
  assert.match(await run(1, 'push'), /still running/);
  api.job = { status: 'completed', result: { ...api.result, dry_run: false } };
  assert.match(await run(0, 'push'), /Pushed 1 new source string/);
  assert.ok(!existsSync(file(pending)));
  assert.ok(!existsSync(file(index)));
});

test('stateless pull overwrites local files directly and rejects incomplete exports', async (t) => {
  const { api, run, file, read, write } = await workspace(t);
  const { readdirSync } = await import('node:fs');
  await run(0, 'pull');
  assert.equal(read('locales/en.json'), '{\n  "title": "Hello"\n}\n');
  write('locales/en.json', '{"title":"Edited","new":"X"}');
  delete api.data.ja;
  assert.match(await run(1, 'pull'), /Invalid server response/);
  assert.match(read('locales/en.json'), /Edited/);
  api.data.ja = {};
  await run(0, 'push');
  assert.equal(api.data.en.title, 'Hello');
  assert.equal(api.data.en.new, 'X');
  await run(0, 'pull', '--publish');
  assert.deepEqual(JSON.parse(read('locales/en.json')), { title: 'Hello', new: 'X' });
  assert.deepEqual(readdirSync(file('.x-locale')).sort(), ['config.yaml', 'workspace.lock']);
});

test('modular pull prunes only selected files and rejects aliases before writing', async (t) => {
  const { api, file, run, read, write } = await workspace(t, 'modular');
  const maps = { en: { title: 'Home' }, ja: {} };
  api.data = {
    modules: { home: maps },
    unassigned: { en: {}, ja: {} },
    manifest: { modules: ['home'], locales: ['en', 'ja'], base_language: 'en' },
  };
  mkdirSync(file('locales/old'));
  write('locales/old/en.json', '{"stale":"old"}');
  symlinkSync('en.json', file('locales/old/ko.json'));
  await run(0, 'pull');
  assert.match(read('locales/old/ko.json'), /stale/);
  assert.ok(existsSync(file('locales/manifest.json')));
  rmSync(file('locales/old/ko.json'));
  await run(0, 'pull', '--force');
  assert.ok(!existsSync(file('locales/old')));
  api.data.modules.home.en.title = 'changed';
  rmSync(file('locales/home/ja.json'));
  symlinkSync('en.json', file('locales/home/ja.json'));
  assert.match(await run(1, 'pull'), /distinct paths/);
  assert.match(read('locales/home/en.json'), /Home/);
  rmSync(file('locales/home/ja.json'));
  symlinkSync('../../outside', file('locales/home/ja.json'));
  assert.match(await run(1, 'pull'), /outside/);
  assert.ok(!existsSync(file('outside')));
});

test('workspace lock blocks mutations but allows dry runs', async (t) => {
  const { run, write, file } = await workspace(t);
  write('locales/en.json', '{}');
  const { openSync, closeSync } = await import('node:fs');
  const fd = openSync(file('.x-locale/workspace.lock'), 'a+');
  t.after(() => closeSync(fd));
  const [helper, ...args] =
    process.platform === 'darwin'
      ? ['/usr/bin/perl', '-e', 'flock(STDIN, 6) or die $!']
      : ['/usr/bin/flock', '-n', '0'];
  execFileSync(helper, args, { stdio: [fd, 'ignore', 'inherit'] });
  assert.match(await run(1, 'push'), /Another loc command/);
  await run(0, 'push', '--dry-run');
});

test('rejects invalid input before HTTP, including unsafe config overrides', async (t) => {
  const { run, api, read, write, file, env } = await workspace(t);
  const original = read(config);
  write('locales/en.json', '{"nested":{"bad":"value"}}');
  assert.match(await run(1, 'push'), /string values/);
  assert.equal(api.calls.length, 1);
  write(config, original + 'secret: [\n');
  const error = await run(1, 'pull');
  assert.match(error, /Invalid YAML.*line \d+/);
  assert.doesNotMatch(error, /secret/);
  write(config, original);
  env.X_LOCALE_API_KEY = 'invalid-ñ';
  const message = await run(1, 'pull');
  assert.match(message, /printable ASCII/);
  assert.doesNotMatch(message, /invalid-ñ/);
  env.X_LOCALE_API_KEY = 'valid';
  await run(2, 'pull', '--locales', 'en,../other');
  assert.ok(!existsSync(file(index)));
  assert.match(read('locales/en.json'), /nested/);
});

test('invalid import responses and concurrent server 409 rejections surface cleanly without local index state', async (t) => {
  const { run, write, file, api } = await workspace(t);
  api.data.en = {};
  write('locales/en.json', '{"title":"One"}');
  api.result = { created: true, updated: 0 };
  assert.match(await run(1, 'push'), /invalid import result/);
  assert.ok(!existsSync(file(pending)));
  assert.ok(!existsSync(file(index)));
  api.code = 409;
  api.result = { detail: { message: 'conflict', tombstones: ['title'] } };
  assert.match(await run(1, 'push'), /Tombstones: title/);
  assert.equal(api.calls.at(-1).query.partial, 'true');
  assert.equal(api.calls.at(-1).query.create_only, 'true');
  assert.ok(!existsSync(file(pending)));
  assert.ok(!existsSync(file(index)));
});

test('canonical pull sorts numeric and astral keys and rejects a malformed later map', async (t) => {
  const { api, run, read } = await workspace(t);
  api.data.en = { 2: 'two', 10: 'ten', '𐀀': 'last', '\ue000': 'before' };
  await run(0, 'pull');
  const before = read('locales/en.json');
  assert.ok(before.indexOf('ten') < before.indexOf('two'));
  assert.ok(before.indexOf('before') < before.indexOf('last'));
  api.data.en = {};
  api.data.ja = { title: null };
  await run(1, 'pull');
  assert.equal(read('locales/en.json'), before);
});

test('noncanonical module names cannot bypass draft overwrite checks', async (t) => {
  const { api, run, file, write } = await workspace(t, 'modular');
  api.data = {
    modules: { auth: api.data },
    unassigned: { en: {}, ja: {} },
    manifest: { modules: ['auth'], locales: ['en', 'ja'], base_language: 'en' },
  };
  for (const name of ['auth ', ' auth', 'Auth', 'auth.v2']) {
    const dir = file('locales/' + name);
    mkdirSync(dir);
    write('locales/' + name + '/en.json', '{"title":"Stale local"}');
    assert.match(await run(3, 'push', '--json'), /module slug/i);
    await run(3, 'push', '--dry-run', '--overwrite', '--force', '--json');
    rmSync(dir, { recursive: true });
  }
  assert.equal(api.calls.length, 1);
  assert.ok(!existsSync(file(index)));
});

test('duplicate JSON keys block uploads and make pulls require consent', async (t) => {
  const { api, run, read, write } = await workspace(t);
  for (const key of ['title', 'ti\\u0074le']) {
    const text = '{"title":"Unsaved","' + key + '":"Hello",}';
    write('locales/en.json', text);
    assert.match(await run(3, 'push', '--overwrite', '--force', '--json'), /duplicate.*title/i);
    await run(3, 'push', '--json');
    const preview = JSON.parse(await run(0, 'pull', '--dry-run', '--json'));
    assert.equal(preview.summary.at_risk, 1);
    await run(5, 'pull', '--json');
    assert.equal(read('locales/en.json'), text);
  }
  assert.ok(!api.calls.some((call) => call.body));
  await run(0, 'pull', '--force');
  assert.deepEqual(JSON.parse(read('locales/en.json')), api.data.en);
  const valid = { title: '"title": "value", }', 'quoted"key': 'title', other: 'title' };
  write('locales/en.json', JSON.stringify(valid).slice(0, -1) + ',}');
  await run(0, 'push', '--overwrite', '--force');
  assert.deepEqual(api.data.en, valid);
});

test('blank output paths and missing values cannot redirect writes or consume --dry-run', async (t) => {
  const { api, run, file, read } = await workspace(t);
  const original = read(config);
  for (const value of ['', '   ', '--dry-run', '--force']) {
    assert.match(await run(2, 'pull', '--output-dir', value, '--json'), /output-dir/);
    await run(2, 'init', '-y', '-o', value, '--json');
  }
  await run(2, 'pull', '--output-dir=', '--json');
  await run(2, 'push', '--output-dir', '--dry-run');
  assert.equal(read(config), original);
  assert.equal(api.calls.length, 1);
  for (const path of ['en.json', '--dry-run', '--force', '.x-locale/workspace.lock'])
    assert.ok(!existsSync(file(path)));
  await run(0, 'pull', '--output-dir', './--dry-run');
  assert.ok(existsSync(file('--dry-run/en.json')));
});

function interruptBeforeRename(ws, name) {
  ws.write(
    'interrupt.cjs',
    `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (require('node:path').basename(to) === ${JSON.stringify(name)}) process.exit(86);
      return rename(from, to);
    };
  `,
  );
  ws.env.NODE_OPTIONS = '--require ./interrupt.cjs';
}

test('interrupted pull keeps atomic target files and reruns cleanly without hidden inventory', async (t) => {
  const ws = await workspace(t);
  const { api, run, file, read, write, env } = ws;
  const { readdirSync } = await import('node:fs');
  api.state.locales = ['en', 'ja'];
  api.data = { en: { title: 'Draft' }, ja: { title: '下書き' } };
  write('locales/ja.json', '{"title":"Before"}');
  interruptBeforeRename(ws, 'ja.json');
  await run(86, 'pull');
  delete env.NODE_OPTIONS;
  assert.match(read('locales/en.json'), /Draft/);
  assert.equal(read('locales/ja.json'), '{"title":"Before"}');
  await run(0, 'pull');
  assert.match(read('locales/ja.json'), /下書き/);
  assert.deepEqual(readdirSync(file('.x-locale')).sort(), ['config.yaml', 'workspace.lock']);
});

test('removing a language from the project leaves local files untouched without hidden inventory', async (t) => {
  const { api, run, file, read, write } = await workspace(t);
  const { readdirSync } = await import('node:fs');
  await run(0, 'pull');
  api.state.locales = ['en'];
  delete api.data.ja;
  api.published = { en: { title: 'Live' } };
  await run(0, 'pull', '--publish');
  assert.match(read('locales/en.json'), /Live/);
  assert.match(read('locales/ja.json'), /こんにちは/);
  write('locales/ja.json', '{"other":"Manual"}');
  await run(0, 'pull');
  assert.match(read('locales/ja.json'), /Manual/);
  assert.deepEqual(readdirSync(file('.x-locale')).sort(), ['config.yaml', 'workspace.lock']);
});

test('public pulls prune unpublished translations in linked module directories and guard malformed files', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  mkdirSync(file('locales/_store/auth'), { recursive: true });
  symlinkSync('_store/auth', file('locales/auth'));
  api.published = { modules: { auth: api.data }, manifest: { modules: ['auth'] } };
  const args = ['pull', '--publish'];
  await run(0, ...args);
  assert.match(read('locales/auth/ja.json'), /こんにちは/);
  api.published = { modules: {}, manifest: { modules: [] } };
  const preview = JSON.parse(await run(0, ...args, '--dry-run', '--json'));
  assert.ok(preview.changes.some((c) => c.action === 'delete' && c.locale === 'ja'));
  // Malformed file in stale linked module blocks pruning until --force.
  write('locales/auth/ja.json', '{bad');
  await run(5, ...args, '--json');
  assert.equal(read('locales/auth/ja.json'), '{bad');
  // Valid locale JSON in stale linked module is pruned directly without --force.
  write('locales/auth/ja.json', '{"title":"Local edit"}');
  await run(0, ...args);
  assert.ok(!existsSync(file('locales/auth/ja.json')));
  assert.ok(statSync(file('locales/auth')).isDirectory());
});

test('a stale linked module cannot prune files outside the locale root', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  mkdirSync(file('outside'));
  write('outside/ja.json', '{"title":"Unrelated"}');
  symlinkSync('../outside', file('locales/auth'));
  api.published = { modules: {}, manifest: { modules: [] } };
  await run(5, 'pull', '--publish', '--force', '--json');
  assert.match(read('outside/ja.json'), /Unrelated/);
  assert.ok(!existsSync(file('locales/manifest.json')));
});

test('a published pull overwrites valid linked source and guards malformed linked source', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  mkdirSync(file('locales/storage'));
  symlinkSync('storage', file('locales/auth'));
  write('locales/storage/en.json', '{bad');
  api.published = { modules: { auth: api.data }, manifest: { modules: ['auth'] } };
  const args = ['pull', '--publish'];
  await run(1, ...args);
  assert.ok(!existsSync(file('locales/storage/ja.json')));
  assert.equal(read('locales/auth/en.json'), '{bad');
  write('locales/storage/en.json', '{"title":"Local source"}');
  await run(0, ...args);
  assert.match(read('locales/auth/en.json'), /Hello/);
});

test('linked modules including _unassigned cannot prune the output root', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  write('locales/ja.json', '{"title":"Unrelated"}');
  api.published = { modules: {}, manifest: { modules: [] } };
  for (const slug of ['_unassigned', 'auth']) {
    const dir = file('locales/' + slug);
    symlinkSync('.', dir);
    await run(5, 'pull', '--publish', '--force', '--json');
    assert.match(read('locales/ja.json'), /Unrelated/);
    rmSync(dir);
  }
});

test('multiple module links cannot claim the same stale files', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  mkdirSync(file('locales/_shared'));
  for (const slug of ['auth', 'home']) symlinkSync('_shared', file('locales/' + slug));
  write('locales/_shared/ja.json', '{"title":"Local edit"}');
  api.published = { modules: {}, manifest: { modules: [] } };
  await run(5, 'pull', '--publish', '--force', '--json');
  assert.match(read('locales/_shared/ja.json'), /Local edit/);
});

test('a dangling module link cannot claim an unreachable file through ..', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  mkdirSync(file('locales/_private'));
  write('locales/_private/ja.json', '{"title":"Private"}');
  const args = ['pull', '--publish', '--force', '--json'];
  for (const slug of ['auth', '_unassigned']) {
    const dir = file('locales/' + slug);
    symlinkSync('missing/../_private', dir);
    assert.ok(!existsSync(dir));
    api.published = { modules: {}, manifest: { modules: [] } };
    await run(5, ...args);
    api.published =
      slug === 'auth'
        ? { modules: { auth: api.data }, manifest: { modules: ['auth'] } }
        : { modules: {}, unassigned: api.data, manifest: { modules: [] } };
    await run(5, ...args);
    assert.match(read('locales/_private/ja.json'), /Private/);
    assert.ok(!existsSync(file('locales/manifest.json')));
    rmSync(dir);
  }
});

test('forced cleanup ignores folders and links that cannot be module slugs', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  mkdirSync(file('locales/_private'));
  mkdirSync(file('locales/Not a module'));
  mkdirSync(file('locales/old'));
  symlinkSync('_private', file('locales/BACKUP'));
  symlinkSync('../old/ja.json', file('locales/Not a module/en.json'));
  write('locales/old/ja.json', '{"title":"Aliased"}');
  write('locales/_private/ja.json', '{"title":"Private"}');
  write('locales/Not a module/ja.json', '{"title":"Backup"}');
  api.published = { modules: {}, manifest: { modules: [] } };
  await run(0, 'pull', '--publish', '--force');
  assert.match(read('locales/_private/ja.json'), /Private/);
  assert.match(read('locales/Not a module/ja.json'), /Backup/);
  assert.match(read('locales/Not a module/en.json'), /Aliased/);
});

test('pruning an empty directory preserves links that traverse it before ..', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  mkdirSync(file('locales/old'));
  mkdirSync(file('locales/_private'));
  symlinkSync('old/../_private', file('locales/auth'));
  write('locales/auth/en.json', '{"title":"Local source"}');
  write('locales/old/ja.json', '{}');
  api.published = { modules: {}, manifest: { modules: [] } };
  await run(0, 'pull', '--publish', '--force');
  assert.ok(!existsSync(file('locales/old/ja.json')));
  assert.ok(statSync(file('locales/auth')).isDirectory());
});

test('existing YAML supports merge defaults and secret keys never appear in errors', async (t) => {
  const { run, write, read, api, url } = await workspace(t);
  write(
    config,
    'defaults: &defaults\n  stage: public\n  api_url: ' +
      url +
      '\n' +
      '<<: *defaults\nproject_id: demo\nstage: draft\napi_key: explicit\nmanifest: false\n',
  );
  await run(0, 'pull');
  assert.equal(api.calls.at(-1).query.stage, 'draft');
  assert.equal(api.calls.at(-1).headers['x-api-key'], 'explicit');
  write(config, read(config) + 'api_key: private\n');
  const message = await run(1, 'pull');
  assert.match(message, /Duplicate YAML key/);
  assert.doesNotMatch(message, /explicit|private/);
});

test('empty modular catalog and legacy push-index files are ignored without empty imports', async (t) => {
  const { run, file, write, api } = await workspace(t, 'modular');
  api.data = { modules: {}, unassigned: { en: {}, ja: {} }, manifest: { modules: [] } };
  mkdirSync(file('locales/auth'));
  write('locales/auth/en.json', '{}');
  write(index, '{"version":1,"entries":{}}');
  assert.match(await run(0, 'push'), /Nothing to push/);
  assert.ok(!api.calls.some((call) => call.body));
});

test('an invalid manifest or directory at a later path prevents every write', async (t) => {
  const { run, file, write, api, read } = await workspace(t, 'modular');
  const maps = { en: { title: 'Remote' }, ja: {} };
  api.data = {
    modules: { auth: maps },
    unassigned: { en: {}, ja: {} },
    manifest: { modules: [], locales: ['en', 'ja'], base_language: 'en' },
  };
  mkdirSync(file('locales/auth'));
  write('locales/auth/en.json', '{"title":"Keep"}');
  assert.match(await run(1, 'pull'), /manifest.modules/);
  api.data.manifest.modules = ['auth'];
  mkdirSync(file('locales/auth/ja.json'));
  assert.match(await run(1, 'pull'), /directory/);
  assert.match(read('locales/auth/en.json'), /Keep/);
  assert.ok(!existsSync(file(pending)));
  assert.ok(!existsSync(file('locales/manifest.json')));
});

test('a pull refuses a symlink to the source', async (t) => {
  const { run, read, file } = await workspace(t);
  await run(0, 'pull');
  const source = read('locales/en.json');
  rmSync(file('locales/ja.json'));
  symlinkSync('en.json', file('locales/ja.json'));
  await run(1, 'pull');
  assert.equal(read('locales/en.json'), source);
  assert.ok(!existsSync(file(pending)));
});

test('invalid locale selectors cannot prune unrelated JSON', async (t) => {
  const { api, run, read, write, file } = await workspace(t);
  write('locales/package.json', '{"name":"translations"}');
  write('locales/en.json', '{"title":"Keep"}');
  assert.match(await run(2, 'pull', '--locales', 'en,package'), /all target languages/);

  assert.equal(api.calls.length, 1);
  assert.equal(read('locales/package.json'), '{"name":"translations"}');
  assert.equal(read('locales/en.json'), '{"title":"Keep"}');
  assert.ok(!existsSync(file(index)));
});

test('duplicate YAML merges fail before choosing a stage', async (t) => {
  const { api, run, write, read } = await workspace(t);
  write(config, read(config) + '<<: {stage: draft}\n<<: {stage: public}');
  assert.match(await run(1, 'pull'), /Duplicate YAML key/);
  assert.equal(api.calls.length, 1);
});

test('legacy public stage in merged YAML warns on pull only and defaults to draft', async (t) => {
  const { api, run, write, read } = await workspace(t);
  write(config, read(config) + 'defaults: &defaults {stage: public}\n<<: *defaults');
  assert.match(await run(0, 'pull'), /--publish/);
  assert.equal(api.calls[1].query.stage, 'draft');
  const pushed = JSON.parse(await run(0, 'push', '--json'));
  assert.deepEqual(pushed.warnings, []);
});

test('unsupported YAML tags fail before HTTP and never print the tag contents', async (t) => {
  const { api, run, write, read } = await workspace(t);
  const original = read(config);
  for (const item of [
    'defaults: &defaults {stage: public}\n? !!merge [<<]\n: *defaults',
    'api_key: !private-tag',
    '? [private-tag]\n: unexpected',
  ]) {
    write(config, original + item);
    const output = await run(1, 'pull');
    assert.match(output, /Invalid YAML.*line/);
    assert.doesNotMatch(output, /private-tag|YAMLWarning/);
    assert.equal(api.calls.length, 1);
  }
});

test('a modular manifest and target files cannot replace the source', async (t) => {
  const { api, file, read, run, write } = await workspace(t, 'modular');
  api.data = {
    modules: { auth: api.data },
    unassigned: { en: {}, ja: {} },
    manifest: { modules: ['auth'], locales: ['en', 'ja'], base_language: 'en' },
  };
  mkdirSync(file('locales/auth'));
  write('locales/auth/en.json', '{"title":"Source"}');
  symlinkSync('auth/en.json', file('locales/manifest.json'));
  assert.match(await run(1, 'pull'), /distinct paths/);
  assert.ok(!existsSync(file('locales/auth/ja.json')));
  rmSync(file('locales/manifest.json'));
  rmSync(file('locales/auth/en.json'));
  write('locales/auth/stored.json', '{"title":"Source"}');
  for (const code of ['en', 'ja'])
    symlinkSync('stored.json', file('locales/auth/' + code + '.json'));
  assert.match(await run(1, 'pull'), /distinct paths/);
  assert.equal(read('locales/auth/en.json'), '{"title":"Source"}');
  assert.ok(!existsSync(file('locales/manifest.json')));
});

test('HTTP_PROXY accepts host and port without a scheme', async (t) => {
  const { api, run, env, url } = await workspace(t);
  env.http_proxy = env.HTTP_PROXY = new URL(url).host;
  env.no_proxy = env.NO_PROXY = '';
  await run(0, 'init', '-y', '-u', 'http://127.0.0.1:1');
  assert.equal(api.calls.length, 2);
});

test('a stalled proxy CONNECT is cancelled by the request deadline', async (t) => {
  const { run, env, write } = await workspace(t);
  const proxy = createServer();
  let connects = 0;
  let watchdogFired = false;
  proxy.on('connect', (_req, socket) => {
    connects++;
    const watchdog = setTimeout(() => {
      watchdogFired = true;
      socket.destroy();
    }, 2000);
    socket.on('error', () => {});
    socket.on('end', () => socket.destroy());
    socket.on('close', () => clearTimeout(watchdog));
    socket.resume();
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  env.https_proxy = env.HTTPS_PROXY = 'http://127.0.0.1:' + proxy.address().port;
  env.no_proxy = env.NO_PROXY = '';
  // Shorten the two-minute request deadline in this child only.
  write(
    'deadline.cjs',
    [
      'const timeout = AbortSignal.timeout.bind(AbortSignal);',
      'AbortSignal.timeout = ms => timeout(ms === 120000 ? 250 : ms);',
    ].join('\n'),
  );
  env.NODE_OPTIONS = '--require ./deadline.cjs';
  await run(1, 'init', '-y', '-u', 'https://127.0.0.1:1');
  assert.equal(connects, 1);
  assert.equal(watchdogFired, false, 'the CLI waited until the proxy closed the connection');
});

test('removed commands and options fail with usage guidance before HTTP or locking', async (t) => {
  const { run, api, file } = await workspace(t);
  const help = await run(0, '--help');
  for (const cmd of ['sync', 'status', 'diff', 'config', 'doctor', 'version']) {
    assert.ok(!help.includes('  ' + cmd + ' '));
    assert.match(await run(2, cmd), /Run loc|Use loc/);
  }
  for (const flag of [
    '--stage',
    '--locales',
    '--all',
    '--layout',
    '--targets-only',
    '--base-language',
    '--full',
  ])
    assert.match(await run(2, 'pull', flag), /loc |Pull includes/);
  await run(2, 'push', '--publish');
  assert.match(await run(2, 'push', '--force'), /requires --overwrite/);
  assert.equal(api.calls.length, 1);
  assert.ok(!existsSync(file('.x-locale/workspace.lock')));
});

test('published pulls overwrite directly and plain push still protects drafts', async (t) => {
  const { api, run, read, write } = await workspace(t);
  await run(0, 'pull');
  api.published = structuredClone(api.data);
  write('locales/en.json', '{"title":"New draft"}');
  await run(0, 'push', '--overwrite', '--force');
  assert.equal(JSON.parse(read('locales/en.json')).title, 'New draft');
  assert.equal(api.data.en.title, 'New draft');
  assert.match(await run(0, 'push'), /Nothing to push/);
  await run(0, 'pull', '--publish');
  assert.equal(JSON.parse(read('locales/en.json')).title, 'Hello');
  // Plain push never overwrites remote draft with older published text.
  assert.match(await run(0, 'push'), /Nothing to push/);
  assert.equal(api.data.en.title, 'New draft');
  // Even with --overwrite, non-interactive push refuses without --force.
  assert.match(await run(1, 'push', '--overwrite'), /--force/);
  assert.equal(api.data.en.title, 'New draft');
});

test('both stages download source and new project languages despite legacy config', async (t) => {
  const { api, run, read, write } = await workspace(t);
  write(config, read(config) + 'stage: public\nlocales: [ja]\n');
  assert.match(await run(0, 'pull'), /--publish/);
  assert.equal(api.calls.at(-1).query.stage, 'draft');
  assert.equal(JSON.parse(read('locales/en.json')).title, 'Hello');
  api.state.locales.push('vi');
  api.data.vi = { title: 'New' };
  await run(0, 'pull');
  assert.equal(JSON.parse(read('locales/vi.json')).title, 'New');
  api.published = { en: { title: 'Live' }, ja: {}, vi: { title: 'Published' } };
  const published = JSON.parse(
    await run(0, 'pull', '--publish', '--output-dir', './build', '--json'),
  );
  assert.deepEqual(published.locales, ['en', 'ja', 'vi']);
  assert.equal(published.stage, 'public');
  assert.equal(JSON.parse(read('build/en.json')).title, 'Live');
  assert.equal(JSON.parse(read('build/vi.json')).title, 'Published');
});

test('legacy branch or restored files never overwrite remote on push and --overwrite requires confirmation', async (t) => {
  const { api, run, write } = await workspace(t);
  api.data.en = { title: 'V2 remote', unchanged: 'Same' };
  await run(0, 'pull');
  // Simulate switching to a legacy branch or restoring older i18n + adding a hotfix key.
  write('locales/en.json', '{"title":"V1 legacy","unchanged":"Same","hotfix":"Fix"}');
  api.result = { created: 1, updated: 0, batch_id: 'batch', diff: { create: ['hotfix'] } };
  const additive = JSON.parse(await run(0, 'push', '--json'));
  assert.equal(additive.mode, 'create');
  assert.equal(additive.summary.created, 1);
  assert.equal(additive.summary.skipped_existing, 2);
  assert.equal(api.data.en.title, 'V2 remote');
  assert.equal(api.data.en.hotfix, 'Fix');

  // Previewing --overwrite lists only differing keys without writing.
  api.result = { created: 0, updated: 1, batch_id: 'batch', diff: { update: ['title'] } };
  const dry = JSON.parse(await run(0, 'push', '--overwrite', '--dry-run', '--json'));
  assert.equal(dry.mode, 'overwrite');
  assert.deepEqual(dry.overwrites, [{ key: 'title', local: 'V1 legacy', remote: 'V2 remote' }]);
  assert.equal(api.data.en.title, 'V2 remote');

  // Non-interactive --overwrite without --force stops with exit code 5.
  const blocked = JSON.parse(await run(5, 'push', '--overwrite', '--json'));
  assert.deepEqual(blocked.overwrites, [{ key: 'title', local: 'V1 legacy', remote: 'V2 remote' }]);
  assert.equal(api.data.en.title, 'V2 remote');

  // With --overwrite --force, only the differing key is uploaded (unchanged keys omitted).
  await run(0, 'push', '--overwrite', '--force');
  const uploadCall = api.calls.at(-1);
  assert.equal(uploadCall.query.partial, 'true');
  assert.equal(uploadCall.query.create_only, undefined);
  assert.deepEqual(uploadCall.body.strings, { title: 'V1 legacy' });
  assert.equal(api.data.en.title, 'V1 legacy');
});

test('previews protect malformed files, never write state', async (t) => {
  const { run, api, file, read, write } = await workspace(t);
  await run(0, 'pull');
  write('locales/en.json', '{"title":"Edited","new":"New"}');
  write('locales/ja.json', '{bad');
  const report = await run(0, 'pull', '--dry-run');
  assert.match(report, /ja.json/);
  assert.match(report, /malformed/i);
  assert.doesNotMatch(report, /Removed from local files/);
  assert.match(await run(0, 'pull', '--dry-run'), /en.json/);
  await run(1, 'pull');
  assert.equal(read('locales/ja.json'), '{bad');
  assert.ok(!existsSync(file(pending)));
  assert.ok(!api.calls.some((c) => c.body && c.query.dry_run !== 'true'));
});

test('interactive --overwrite prompt defaults to no and updates remote on explicit confirmation', async (t) => {
  const { api, write, file, env } = await workspace(t);
  write('locales/en.json', '{"title":"Local edit","fresh":"Added"}');
  write(
    'tty.cjs',
    "for (const stream of [process.stdin,process.stdout]) Object.defineProperty(stream,'isTTY',{value:true});",
  );
  const { spawn } = await import('node:child_process');
  async function answer(reply) {
    const child = spawn(process.execPath, [bin, 'push', '--overwrite'], {
      cwd: file('.'),
      env: { ...env, NO_COLOR: '1', NODE_OPTIONS: '--require ./tty.cjs' },
      timeout: 6000,
    });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (String(chunk).includes('[y/N]')) child.stdin.write(reply + '\n');
    });
    const exit = await new Promise((resolve) => child.on('close', resolve));
    assert.match(out, /Overwrite 1 existing remote draft string/);
    assert.match(out, /Remote +"Hello"/);
    assert.match(out, /Local +"Local edit"/);
    assert.match(out, /Continue/);
    return exit;
  }
  assert.equal(await answer(''), 1);
  assert.equal(api.data.en.title, 'Hello');
  assert.equal(api.data.en.fresh, undefined);
  api.result = {
    created: 1,
    updated: 1,
    batch_id: 'batch',
    diff: { create: ['fresh'], update: ['title'] },
  };
  assert.equal(await answer('y'), 0);
  assert.equal(api.data.en.title, 'Local edit');
  assert.equal(api.data.en.fresh, 'Added');
});

test('version, JSON errors and quiet output are safe for automation', async (t) => {
  const { run, api, write, read } = await workspace(t);
  assert.match(await run(0, '--version'), /Node.*v?\d+\./i);
  assert.match(JSON.parse(await run(0, '--version', '--json')).version, /^\d+\.\d+\.\d+$/);

  assert.equal(await run(0, 'pull', '--quiet'), '');
  assert.equal(JSON.parse(await run(2, 'pull', '--locales', '', '--json')).error.code, 2);
  api.data.ja = null;
  assert.equal(JSON.parse(await run(4, 'pull', '--json')).error.code, 4);
  write(config, read(config) + 'manifest: false\n');
  assert.equal(JSON.parse(await run(3, 'pull', '--json')).error.code, 3);
});

test('reinitialization preserves settings and never forwards a saved key to another origin', async (t) => {
  const { run, read, write, env, api, url } = await workspace(t);
  write(
    config,
    read(config).replace('manifest: true', 'manifest: false') +
      'api_key: saved-secret\ncustom: keep\nstage: public\nlocales: [ja]\n',
  );
  delete env.X_LOCALE_API_KEY;
  const result = await run(0, 'init', '-y');
  assert.match(result, /Git/);
  assert.doesNotMatch(result, /saved-secret/);
  assert.match(read(config), /custom: keep/);
  assert.doesNotMatch(read(config), /stage:|locales:/);
  assert.match(read(config), /manifest: false/);
  assert.match(await run(1, 'init', '-y', '-u', url + '/different'), /API key is required/);
  assert.equal(api.calls.length, 2);
});

test('target conflicts never suggest uploading and previews show both values', async (t) => {
  const { run, api, write } = await workspace(t);
  await run(0, 'pull');
  write('locales/ja.json', '{"title":"Local target"}');
  api.data.ja.title = 'Remote target';

  const preview = await run(0, 'pull', '--dry-run');
  assert.match(preview, /Local target/);
  assert.match(preview, /Remote target/);
  const data = JSON.parse(await run(0, 'pull', '--dry-run', '--json'));
  assert.equal(data.changes.find((c) => c.locale === 'ja').changes[0].remote, 'Remote target');
  await run(0, 'pull', '--force');
});

test('unsafe paths and invalid filters have distinct detailed exit codes', async (t) => {
  const { run, file, api } = await workspace(t);
  assert.equal(JSON.parse(await run(2, 'pull', '--locales', '../en', '--json')).error.code, 2);
  assert.equal(api.calls.length, 1);
  symlinkSync('en.json', file('locales/ja.json'));
  const output = JSON.parse(await run(5, 'pull', '--force', '--json'));
  assert.match(output.error.message, /distinct paths/);
  assert.equal(output.error.code, 5);
  assert.equal(output.command, 'pull');
});

test('stateless pull never writes history or pull inventory and previews local/remote diffs on dry-run', async (t) => {
  const { run, read, write, file, api } = await workspace(t);
  const { readdirSync } = await import('node:fs');
  await run(0, 'pull');
  api.published = { en: { title: 'Public' }, ja: {} };
  await run(0, 'pull', '--publish', '--output-dir', 'dist');
  assert.equal(JSON.parse(read('dist/en.json')).title, 'Public');
  assert.deepEqual(readdirSync(file('.x-locale')).sort(), ['config.yaml', 'workspace.lock']);
  // Local edits are shown in --dry-run and overwritten cleanly on pull without --force.
  write('locales/en.json', '{"title":"Local edit"}');
  api.data.en.title = 'Changed remotely';
  const dry = JSON.parse(await run(0, 'pull', '--dry-run', '--json'));
  assert.deepEqual(dry.changes[0].changes[0], {
    key: 'title',
    action: 'update',
    local: 'Local edit',
    remote: 'Changed remotely',
  });
  assert.equal(dry.summary.at_risk, 0);
  await run(0, 'pull');
  assert.equal(JSON.parse(read('locales/en.json')).title, 'Changed remotely');
  assert.deepEqual(readdirSync(file('.x-locale')).sort(), ['config.yaml', 'workspace.lock']);
});

test('interactive pull prompt guards malformed files and defaults to no', async (t) => {
  const { read, write, file, env } = await workspace(t);
  write('locales/en.json', '{bad');
  write(
    'tty.cjs',
    "for (const stream of [process.stdin,process.stdout]) Object.defineProperty(stream,'isTTY',{value:true});",
  );
  const { spawn } = await import('node:child_process');
  async function answer(reply) {
    const child = spawn(process.execPath, [bin, 'pull'], {
      cwd: file('.'),
      env: { ...env, NO_COLOR: '1', NODE_OPTIONS: '--require ./tty.cjs' },
      timeout: 6000,
    });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (String(chunk).includes('[y/N]')) child.stdin.write(reply + '\n');
    });
    const exit = await new Promise((resolve) => child.on('close', resolve));
    assert.match(out, /Malformed or unreadable locale file/);
    assert.match(out, /Continue/);
    assert.doesNotMatch(out, /\x1b\[3[0-9]m/);
    return exit;
  }
  assert.equal(await answer(''), 1);
  assert.equal(read('locales/en.json'), '{bad');
  assert.equal(await answer('y'), 0);
  assert.match(read('locales/en.json'), /Hello/);
});

test('stateless pull dry-run reports missing local keys as create and overwrites directly', async (t) => {
  const { api, run, write, read } = await workspace(t);
  await run(0, 'pull');
  write('locales/en.json', '{}');
  api.data.en.title = 'Updated elsewhere';
  const diff = JSON.parse(await run(0, 'pull', '--dry-run', '--json'));
  assert.deepEqual(diff.changes[0].changes[0], { key: 'title', action: 'create' });
  await run(0, 'pull');
  assert.equal(JSON.parse(read('locales/en.json')).title, 'Updated elsewhere');
});

test('published-only keys from sync-state are skipped on push without prior pull state', async (t) => {
  const { api, run, write, read } = await workspace(t);
  api.published = { en: { old_name: 'Live' }, ja: {} };
  // Fresh workspace containing an old published key (no prior loc pull --publish).
  write('locales/en.json', '{"old_name":"Live","fresh":"New"}');
  api.result = { created: 1, updated: 0, batch_id: 'batch', diff: { create: ['fresh'] } };
  const report = JSON.parse(await run(0, 'push', '--json'));
  assert.deepEqual(report.changes.skipped_published, ['old_name']);
  assert.deepEqual(
    api.calls.filter((c) => c.body).map((c) => c.body.strings),
    [{ fresh: 'New' }],
  );
  assert.deepEqual(JSON.parse(read('locales/en.json')), { old_name: 'Live', fresh: 'New' });

  // Even with --overwrite --force, published-only keys missing from draft are skipped.
  const forced = await run(0, 'push', '--overwrite', '--force');
  assert.match(forced, /published-only.*old_name/);
  assert.match(forced, /Nothing to push/);
});

test('published modular keys from sync-state stay scoped to their module without local state', async (t) => {
  const { api, run, file, write } = await workspace(t, 'modular');
  api.state.allow_duplicate_keys = true;
  api.published = {
    modules: { auth: { en: { title: 'Published' }, ja: {} }, home: { en: {}, ja: {} } },
    manifest: { modules: ['auth', 'home'] },
  };
  api.data = { modules: {}, unassigned: { en: {}, ja: {} }, manifest: { modules: [] } };
  mkdirSync(file('locales/auth'));
  mkdirSync(file('locales/home'));
  write('locales/auth/en.json', '{"title":"Published"}');
  write('locales/home/en.json', '{"title":"New"}');
  api.result = { created: 1, updated: 0, batch_id: 'batch', diff: { create: ['home/title'] } };
  const report = JSON.parse(await run(0, 'push', '--json'));
  assert.deepEqual(report.changes.skipped_published, ['auth/title']);
  assert.deepEqual(api.calls.at(-1).body.modules, { home: { en: { title: 'New' } } });
});

test('config hides credentials in invalid review URLs and uses the effective environment override', async (t) => {
  const { run, read, write, env } = await workspace(t);
  const original = read(config);
  write(config, original + 'web_url: https://user:review-url-test-secret@host\n');
  write('locales/en.json', '{"created":"New"}');
  const output = await run(0, 'push', '--json');
  assert.equal(JSON.parse(output).review, undefined);

  assert.doesNotMatch(output, /review-url-test-secret/);
  write(config, original);
  env.XLOCALE_WEB_URL = 'https://app.example.org/';
  write('locales/en.json', '{"created":"New","second":"Another"}');
  assert.equal(
    JSON.parse(await run(0, 'push', '--json')).review,
    'https://app.example.org/projects/demo/batches/batch',
  );
});

test('switching between draft and published pulls works statelessly without prompts', async (t) => {
  const { run, api, read, write } = await workspace(t);
  api.published = { en: { title: 'Live' }, ja: { title: 'Published' } };
  await run(0, 'pull');
  await run(0, 'pull', '--publish');
  assert.equal(JSON.parse(read('locales/ja.json')).title, 'Published');
  write('locales/ja.json', '{"title":"Local after public"}');
  await run(0, 'pull');
  assert.equal(JSON.parse(read('locales/ja.json')).title, 'こんにちは');
});

test('bare invocation shows usage instead of an internal Commander error', async () => {
  const result = await execute(process.execPath, [bin]).catch((error) => error);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /Usage: loc/);
  assert.doesNotMatch(result.stderr, /outputHelp/);
});

test('interactive initialization only asks for the server, hidden key and output directory', async (t) => {
  const { file, write, read, url, env } = await workspace(t);
  rmSync(file(config));
  delete env.X_LOCALE_API_KEY;
  write(
    'tty.cjs',
    "for (const stream of [process.stdin,process.stdout]) Object.defineProperty(stream,'isTTY',{value:true});",
  );
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [bin, 'init'], {
    cwd: file('.'),
    env: { ...env, NO_COLOR: '1', NODE_OPTIONS: '--require ./tty.cjs' },
    timeout: 8000,
  });
  const prompts = [
    ['API URL', url],
    ['API key', 'private-wizard-key'],
    ['Output directory', './strings'],
  ];
  let out = '';
  child.stdout.on('data', (chunk) => {
    out += chunk;
    if (prompts.length && out.includes(prompts[0][0])) child.stdin.write(prompts.shift()[1] + '\n');
  });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, out);
  assert.equal(prompts.length, 0);
  assert.doesNotMatch(out, /private-wizard-key|Pull stage|Web URL/);
  assert.match(read(config), /output_dir: .\/strings/);
  assert.doesNotMatch(read(config), /stage:|locales:/);
});

test('push rejects a source shared by two modules', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  api.state.allow_duplicate_keys = true;
  api.data = {
    modules: {
      auth: { en: { title: 'Auth draft' }, ja: {} },
      home: { en: { title: 'Home draft' }, ja: {} },
    },
    unassigned: { en: {}, ja: {} },
    manifest: { modules: ['auth', 'home'] },
  };
  mkdirSync(file('locales/home'));
  write('locales/home/en.json', '{"title":"Local"}');
  symlinkSync('home', file('locales/auth'));
  assert.match(await run(5, 'push', '--json'), /distinct source files/);
  assert.match(await run(5, 'push', '--overwrite', '--force', '--json'), /distinct source files/);
  assert.equal(read('locales/home/en.json'), '{"title":"Local"}');
  assert.ok(!api.calls.some((c) => c.body));
  assert.ok(!existsSync(file(index)));
  assert.ok(!existsSync(file(pending)));
});

test('push and subsequent pull accept dashboard edits cleanly without writing local state', async (t) => {
  const { api, run, file, read, write } = await workspace(t);
  const { readdirSync } = await import('node:fs');
  api.data.en = {};
  write('locales/en.json', '{"fresh":"Initial"}');
  api.result = { created: 1, updated: 0, batch_id: 'batch', diff: { create: ['fresh'] } };
  await run(0, 'push');
  // Copywriter edits the newly pushed string on the dashboard.
  api.data.en.fresh = 'Edited in dashboard';
  await run(0, 'pull');
  assert.equal(JSON.parse(read('locales/en.json')).fresh, 'Edited in dashboard');
  assert.deepEqual(readdirSync(file('.x-locale')).sort(), ['config.yaml', 'workspace.lock']);
});

test('default push rejects an older backend that omits sync-state.keys', async (t) => {
  const { api, run, write } = await workspace(t);
  write('locales/en.json', '{"fresh":"New"}');
  api.omitSyncKeys = true;
  const out = await run(4, 'push', '--json');
  assert.match(out, /sync-state\.keys.*Update the backend/);
  assert.ok(!api.calls.some((c) => c.body));
});

test('outdated CLI HTTP 426 response surfaces upgrade guidance cleanly', async (t) => {
  const { api, run, write } = await workspace(t);
  write('locales/en.json', '{"fresh":"New"}');
  api.syncCode = 426;
  api.syncResult = {
    detail: {
      code: 'cli_upgrade_required',
      message: 'Upgrade x-locale-cli to 0.3.0 or newer.',
      min_version: '0.3.0',
    },
  };
  const out = await run(4, 'push', '--json');
  assert.match(out, /Upgrade x-locale-cli to 0\.3\.0/);
  assert.ok(!api.calls.some((c) => c.body));
  assert.match(await run(1, 'pull'), /Upgrade x-locale-cli to 0\.3\.0/);
});

test('concurrent create_only skips report skipped_existing accurately for push and overwrite without updates', async (t) => {
  const { api, run, write } = await workspace(t);
  api.data.en = { existing: 'Same' };
  write('locales/en.json', '{"existing":"Same","race":"Mine","fresh":"New"}');
  // Teammate creates "race" after sync-state/export and before strings/import completes.
  api.onImport = () => {
    api.data.en.race = 'Dashboard copy';
    api.result = { created: 1, updated: 0, batch_id: 'batch', diff: { create: ['fresh'] } };
  };
  const additive = JSON.parse(await run(0, 'push', '--json'));
  assert.equal(additive.summary.sent, 2);
  assert.equal(additive.summary.created, 1);
  assert.equal(additive.summary.skipped_existing, 2);
  assert.equal(api.data.en.race, 'Dashboard copy');
  assert.equal(api.data.en.fresh, 'New');

  // With --overwrite (and no --force) when no existing keys differ (toUpdate is empty),
  // upload still sends create_only=true so a concurrently created key is not overwritten.
  api.data.en = { existing: 'Same' };
  write('locales/en.json', '{"existing":"Same","race2":"Mine","fresh2":"New"}');
  api.onImport = () => {
    api.data.en.race2 = 'Dashboard copy 2';
    api.result = { created: 1, updated: 0, batch_id: 'batch', diff: { create: ['fresh2'] } };
  };
  const overwriteNewOnly = JSON.parse(await run(0, 'push', '--overwrite', '--json'));
  const syncCall = api.calls.findLast((c) => c.path.endsWith('/sync-state'));
  assert.equal(syncCall.query.include_published_only, 'true');
  assert.equal(syncCall.query.include_keys, undefined);
  const uploadCall = api.calls.at(-1);
  assert.equal(uploadCall.query.create_only, 'true');
  assert.equal(overwriteNewOnly.summary.created, 1);
  assert.equal(overwriteNewOnly.summary.skipped_existing, 1);
  assert.equal(api.data.en.race2, 'Dashboard copy 2');
  assert.equal(api.data.en.fresh2, 'New');
});

test('interactive --overwrite aborts if the remote draft changes while waiting for confirmation', async (t) => {
  const { api, write, file, env } = await workspace(t);
  write(
    'tty.cjs',
    "for (const stream of [process.stdin,process.stdout]) Object.defineProperty(stream,'isTTY',{value:true});",
  );
  const { spawn } = await import('node:child_process');
  async function confirmAfterMutation(mutate) {
    const beforeBodies = api.calls.filter((c) => c.body).length;
    const child = spawn(process.execPath, [bin, 'push', '--overwrite', '--detailed-exit-codes'], {
      cwd: file('.'),
      env: { ...env, NO_COLOR: '1', NODE_OPTIONS: '--require ./tty.cjs' },
      timeout: 6000,
    });
    let out = '';
    let err = '';
    let mutated = false;
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (!mutated && out.includes('[y/N]')) {
        mutated = true;
        mutate();
        child.stdin.write('y\n');
      }
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    const exit = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(exit, 5, out + err);
    assert.match(err, /Remote draft changed during review/);
    assert.equal(api.calls.filter((c) => c.body).length, beforeBodies);
  }

  // Case 1: a copywriter updates the differing remote key while the prompt is open.
  api.data.en = { title: 'Remote v1' };
  write('locales/en.json', '{"title":"Local edit","fresh":"Added"}');
  await confirmAfterMutation(() => {
    api.data.en.title = 'Remote v2';
  });
  assert.equal(api.data.en.title, 'Remote v2');

  // Case 2: a teammate creates a key that was previewed as brand-new while the prompt is open.
  api.data.en = { title: 'Remote v1' };
  await confirmAfterMutation(() => {
    api.data.en.fresh = 'Created on dashboard';
  });
  assert.equal(api.data.en.fresh, 'Created on dashboard');
});

test('unreadable locale files fail cleanly without EACCES and are replaced interactively or with --force', async (t) => {
  if (process.getuid?.() === 0) return;
  const { run, file, read, write, env } = await workspace(t);
  write('locales/en.json', '{"title":"Locked"}');
  chmodSync(file('locales/en.json'), 0o000);
  t.after(() => {
    try {
      chmodSync(file('locales/en.json'), 0o600);
    } catch {}
  });
  const preview = JSON.parse(await run(0, 'pull', '--dry-run', '--json'));
  assert.equal(preview.summary.at_risk, 1);
  assert.match(await run(5, 'pull', '--json'), /Malformed or unreadable locale file/);

  // Interactive pull exercises fingerprints() on unreadable files before and after consent.
  write(
    'tty.cjs',
    "for (const stream of [process.stdin,process.stdout]) Object.defineProperty(stream,'isTTY',{value:true});",
  );
  const { spawn } = await import('node:child_process');
  async function answer(reply) {
    const child = spawn(process.execPath, [bin, 'pull'], {
      cwd: file('.'),
      env: { ...env, NO_COLOR: '1', NODE_OPTIONS: '--require ./tty.cjs' },
      timeout: 6000,
    });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (String(chunk).includes('[y/N]')) child.stdin.write(reply + '\n');
    });
    const exit = await new Promise((resolve) => child.on('close', resolve));
    assert.match(out, /Malformed or unreadable locale file/);
    return exit;
  }
  assert.equal(await answer(''), 1);
  assert.equal(await answer('y'), 0);
  assert.deepEqual(JSON.parse(read('locales/en.json')), { title: 'Hello' });

  chmodSync(file('locales/en.json'), 0o000);
  await run(0, 'pull', '--force');
  assert.deepEqual(JSON.parse(read('locales/en.json')), { title: 'Hello' });
});

test('empty string keys are rejected on push and treated as malformed on pull', async (t) => {
  const { api, run, read, write } = await workspace(t);
  write('locales/en.json', '{"":"Empty","ok":"Fine"}');
  api.calls.length = 0;
  const pushErr = await run(3, 'push', '--detailed-exit-codes');
  assert.match(pushErr, /key must not be empty/);
  assert.equal(api.calls.length, 0);
  assert.match(await run(5, 'pull', '--json'), /Malformed or unreadable locale file/);
  await run(0, 'pull', '--force');
  assert.deepEqual(JSON.parse(read('locales/en.json')), { title: 'Hello' });
});

test('non-interactive overwrite and pull preview output escape terminal control and bidi characters', async (t) => {
  const { api, run, write } = await workspace(t);
  const key = 'bad\x1b[31m\u202ekey';
  api.data.en = { [key]: 'Initial' };
  await run(0, 'pull');
  api.data.en = { [key]: '\x9b31mRemote\u202eText' };
  write('locales/en.json', JSON.stringify({ [key]: 'Local' }));
  api.result = { created: 0, updated: 1, batch_id: 'batch', diff: { update: [key] } };
  const pushDry = await run(0, 'push', '--overwrite', '--dry-run');
  assert.match(pushDry, /bad\\u001b\[31m\\u202ekey/);
  assert.match(pushDry, /\\u009b31mRemote\\u202eText/);
  assert.ok(!pushDry.includes('\x1b'));
  assert.ok(!pushDry.includes('\x9b'));
  assert.ok(!pushDry.includes('\u202e'));
  const pushBlocked = await run(5, 'push', '--overwrite', '--detailed-exit-codes');
  assert.match(pushBlocked, /\\u009b31mRemote\\u202eText/);
  assert.ok(!pushBlocked.includes('\x1b'));
  assert.ok(!pushBlocked.includes('\x9b'));
  assert.ok(!pushBlocked.includes('\u202e'));
  const pullOut = await run(0, 'pull', '--dry-run');
  assert.match(pullOut, /bad\\u001b\[31m\\u202ekey/);
  assert.match(pullOut, /\\u009b31mRemote\\u202eText/);
  assert.ok(!pullOut.includes('\x1b'));
  assert.ok(!pullOut.includes('\x9b'));
  assert.ok(!pullOut.includes('\u202e'));
});

test('unrecognized manifest blocks pull until --force and legacy .x-locale state files are ignored', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  api.data = {
    modules: { auth: api.data },
    unassigned: { en: {}, ja: {} },
    manifest: { modules: ['auth'], locales: ['en', 'ja'], base_language: 'en' },
  };
  write('locales/manifest.json', '{"name":"My PWA"}');
  write('.x-locale/push-index.json', '{"legacy":true}');
  mkdirSync(file('.x-locale/history'), { recursive: true });
  write('.x-locale/history/old.json', '{"legacy":true}');
  write('.x-locale/pull-files-old.json', '[]');

  assert.match(await run(5, 'pull', '--json'), /Unrecognized manifest/);
  assert.equal(read('locales/manifest.json'), '{"name":"My PWA"}');
  await run(0, 'pull', '--force');
  assert.deepEqual(JSON.parse(read('locales/manifest.json')).modules, ['auth']);
  // Legacy files from CLI 0.2.0 are ignored (never read, modified, or deleted).
  assert.equal(read('.x-locale/push-index.json'), '{"legacy":true}');
  assert.equal(read('.x-locale/history/old.json'), '{"legacy":true}');
  assert.equal(read('.x-locale/pull-files-old.json'), '[]');
});
