import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import {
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
const version = { string_id: '11111111-2222-4333-8444-555555555555', source_revision: 7 };
const expectedSource = (source_hash) => ({ ...version, source_hash });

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
    result: undefined,
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const query = Object.fromEntries(url.searchParams);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    api.calls.push({ path: url.pathname, query, headers: req.headers, body: raw && JSON.parse(raw) });
    const project = '/api/projects/demo/';
    let body;
    if (url.pathname === '/api/bootstrap')
      body = { slug: 'demo', layout, base_language: 'en', target_languages: ['ja'] };
    else if (url.pathname === project + 'sync-state') body = { stage: query.stage, ...state };
    else if (url.pathname === project + 'export') {
      const data = query.stage === 'public' && api.published ? api.published : api.data;
      if (query.locale && !state.locales.includes(query.locale)) {
        res.statusCode = 400;
        body = { detail: 'Unknown locale' };
      } else if (!query.locale) body = data;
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
      if (query.source_versions === 'true' && !api.noVersions) {
        const keys = layout === 'flat'
          ? Object.keys(data.en ?? {})
          : Object.entries(data.modules ?? {}).flatMap(([slug, maps]) =>
              Object.keys(maps.en ?? {}).map(key => slug + '/' + key));
        body = {
          export: body,
          source_versions: api.versions ?? Object.fromEntries(keys.map(key => [key, version])),
        };
      }
    } else if (url.pathname === project + 'strings/import/checked') {
      api.onImport?.();
      const expected = Object.values(JSON.parse(raw).expected_sources);
      const created = expected.filter((hash) => hash === null).length;
      const result = api.result ?? { created, updated: expected.length - created, batch_id: 'batch' };
      if (
        !api.skipImport &&
        layout === 'flat' &&
        query.dry_run === 'false' &&
        !api.code &&
        !api.job &&
        result.dry_run === undefined &&
        typeof result.created === 'number'
      )
        api.data.en = { ...api.data.en, ...JSON.parse(raw).strings };
      res.statusCode = api.code ?? 200;
      body = api.job ? { job_id: 'job' } : { dry_run: query.dry_run === 'true', ...result };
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
    const result = await execute(process.execPath, [bin, ...args], { cwd, env, timeout: 10000 }).catch(
      (error) => error,
    );
    const output = result.stdout + result.stderr;
    assert.equal(result.code ?? 0, code, args.join(' ') + '\n' + output);
    return output;
  }
  await run(0, 'init', '-u', url, '-y');
  mkdirSync(file('locales'));
  async function answer(code, reply, ...args) {
    const terminal = fileURLToPath(new URL('../e2e/terminal.cjs', import.meta.url));
    const child = spawn(process.execPath, ['--require', terminal, bin, ...args], {
      cwd,
      env,
      timeout: 6000,
    });
    let out = '';
    const responses = Array.isArray(reply) ? [...reply] : undefined;
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const question = String(chunk);
      if (!question.includes('[y/N]') && !question.includes('[s] ')) return;
      const next = responses ? responses.shift()
        : question.includes('[y/N]') ? reply : question.includes('Resolve with') ? 'l' : 'a';
      if (question.includes('[y/N]')) api.onConfirm?.();
      if (next === undefined) child.stdin.end();
      else child.stdin.write(next + '\n');
    });
    child.stderr.on('data', (chunk) => { out += chunk; });
    const exit = await new Promise((resolve) => child.on('close', resolve));
    if (!responses) assert.match(out, args[0] === 'pull' ? /Continue/ : /Apply these changes to the remote draft/);
    assert.doesNotMatch(out, /\x1b\[3[0-9]m/);
    assert.equal(exit, code, out);
    return out;
  }
  return { api, run, answer, file, read, write, env, url };
}

const config = '.x-locale/config.yaml';
const index = '.x-locale/push-index.json';
const pending = '.x-locale/push-index.pending';

for (const layout of ['flat', 'modular']) {
  test(layout + ' resolves symlinks before .. for reads, writes and index scope', async (t) => {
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
    if (layout === 'flat') api.data.en = {};
    await run(0, 'push', '--output-dir', dir);
    const body = api.calls.at(-1).body;
    assert.deepEqual(layout === 'flat' ? body.strings : body.modules.home.en, { title: 'Source' });
    assert.equal(JSON.parse(read(index)).output_dir, realpathSync(file('shared/locales')));
    if (layout === 'modular') {
      api.data = {
        modules: { home: api.data },
        unassigned: { en: {}, ja: {} },
        manifest: { modules: ['home'], locales: ['en', 'ja'], base_language: 'en' },
      };
    }
    if (layout === 'flat') api.data.en.title = 'Hello';
    await run(0, 'init', '-u', url, '-o', dir, '-y');
    await run(0, 'pull');
    assert.equal(JSON.parse(read(source)).title, 'Hello');
    assert.equal(JSON.parse(read(other)).title, 'Unrelated');
    assert.match(await run(0, 'push'), /Nothing to push/);
    if (layout === 'modular') {
      delete api.data.modules.home.ja;
      delete api.data.unassigned.ja;
      api.data.manifest.locales = ['en'];
    }
    await run(0, 'status', '--output-dir', file('app') + '/../locales');
  });
}

test('a fresh pull rejects case-only locale collisions before writing any files', async (t) => {
  const { api, run, file } = await workspace(t);
  api.state.locales = ['en', 'EN'];
  api.data = { en: { title: 'Original' }, EN: { title: '' } };
  const error = await run(1, 'pull', '--output-dir', 'fresh', '--locales', 'en,EN');
  assert.match(error, /differ only by case/);
  assert.match(error, /\ben\b/);
  assert.match(error, /\bEN\b/);
  assert.ok(!existsSync(file('fresh')));
  assert.ok(!existsSync(file(index)));
  assert.ok(!existsSync(file(pending)));
});

test('a partial pull cannot overwrite an unselected case variant', async (t) => {
  const { api, run, read, write } = await workspace(t);
  api.state.locales.push('EN');
  api.data.EN = { title: 'Translation' };
  write('locales/en.json', '{"title":"Source"}');
  await run(1, 'pull', '--locales', 'EN');
  assert.equal(JSON.parse(read('locales/en.json')).title, 'Source');
  await run(0, 'pull', '--locales', 'ja');
  assert.equal(JSON.parse(read('locales/ja.json')).title, 'こんにちは');
});

test('pruning tolerates unselected alias loops but rejects a loop on a write target', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  api.data = {
    modules: { auth: api.data },
    unassigned: { en: {}, ja: {} },
    manifest: { modules: ['auth'], locales: ['en', 'ja'], base_language: 'en' },
  };
  mkdirSync(file('locales/auth'));
  write('locales/auth/ko.json', '{}');
  symlinkSync('loop', file('locales/auth/loop'));
  symlinkSync('loop/target.json', file('locales/auth/ja.json'));
  await run(0, 'pull', '--locales', 'en,ko');
  assert.ok(!existsSync(file('locales/auth/ko.json')));
  assert.equal(JSON.parse(read('locales/auth/en.json')).title, 'Hello');
  const before = read(index);
  api.data.modules.auth.en.title = 'Changed';
  assert.match(await run(1, 'pull'), /symbolic links/);
  assert.equal(JSON.parse(read('locales/auth/en.json')).title, 'Hello');
  assert.equal(read(index), before);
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
  assert.match(read(config), /project_slug: demo/);
  assert.doesNotMatch(read(config), /test-key|api_key/);
  assert.equal(statSync(file(config)).mode & 0o777, 0o600);
  assert.match(await run(1, 'init', '-u', url), /already exists/);
  write(config, read(config) + 'stage: public\n');
  assert.match(await run(1, 'status'), /Duplicate YAML key/);
  await run(2, 'pull', '--stage', 'invalid');
});

test('delta push uses v2 push index, preserves strings, checks draft and never deletes orphans', async (t) => {
  const { answer, api, run, file, write, read, url } = await workspace(t);
  write('locales/en.json', '{"title":"Hello","__proto__":"  ,}", "empty":"",}');
  await run(0, 'push', '--dry-run');
  assert.equal(existsSync(file(index)), false);
  assert.equal(api.calls.at(-1).body.strings.__proto__, '  ,}');
  assert.match(await run(0, 'push'), /Review: .*\/projects\/demo\/batches\/batch/);
  const stored = JSON.parse(read(index));
  assert.equal(stored.version, 2);
  assert.equal(stored.api_origin, url);
  assert.equal(stored.entries.title, '185f8db32271fe25f561a6fc938b2e264306ec304eda518007d1764826381969');
  await run(2, 'push', '--stage', 'public');
  assert.match(await run(0, 'push'), /Nothing to push/);
  assert.equal(api.calls.at(-1).query.stage, 'draft');
  write('locales/en.json', '{"title":"New"}');
  assert.match(await answer(0, 'y', 'push'), /Removed locally/);
  assert.deepEqual(api.calls.at(-1).body, {
    strings: { title: 'New' },
    base_language: 'en',
    expected_sources: { title: expectedSource(stored.entries.title) },
  });
  assert.equal(api.calls.at(-1).query.partial, 'true');
  assert.equal(JSON.parse(read(index)).entries.empty, stored.entries.empty);
  api.state.pending_remove = ['title'];
  assert.match(await run(1, 'sync'), /Restore them/);
  assert.match(api.calls.at(-1).path, /export$/);
  assert.match(await run(1, 'push', '--full'), /Pending remove/);
});

test('async failure, timeout, recovery and successful polling', async (t) => {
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
  assert.ok(existsSync(file(pending)));
  api.job = { status: 'completed', result: { created: 1, updated: 0, dry_run: false } };
  assert.match(await run(0, 'push'), /live draft/);
  assert.ok(!existsSync(file(pending)));
  assert.ok(existsSync(file(index)));
});

test('pull scope, index, status, sync and incomplete exports', async (t) => {
  const { answer, api, run, file, read, write } = await workspace(t);
  await run(0, 'pull');
  const before = read(index);
  assert.equal(read('locales/en.json'), '{\n  "title": "Hello"\n}\n');
  await run(0, 'status');
  write('locales/en.json', '{"title":"Edited","new":"X"}');
  assert.match(await run(1, 'status'), /Source text differs/);
  await run(0, 'pull', '--locales', 'ja', '--stage', 'public');
  assert.equal(read(index), before);
  assert.match(read('locales/en.json'), /Edited/);
  delete api.data.ja;
  assert.match(await run(1, 'pull'), /Invalid server response/);
  assert.match(read('locales/en.json'), /Edited/);
  api.data.ja = {};
  assert.match(await answer(0, 'y', 'sync'), /Sync summary/);
  await run(0, 'pull', '--stage', 'public', '--force');
  assert.ok(!existsSync(file(index)));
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
  const before = read(index);
  api.data.modules.home.en.title = 'changed';
  rmSync(file('locales/home/ja.json'));
  symlinkSync('en.json', file('locales/home/ja.json'));
  assert.match(await run(1, 'pull'), /distinct paths/);
  assert.match(read('locales/home/en.json'), /Home/);
  assert.equal(read(index), before);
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
  const [helper, ...args] = process.platform === 'darwin'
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
  assert.match(await run(1, 'sync'), /string values/);
  assert.equal(api.calls.length, 1);
  write(config, original + 'secret: [\n');
  const error = await run(1, 'pull');
  assert.match(error, /Invalid YAML.*line \d+/);
  assert.doesNotMatch(error, /secret/);
  write(config, original);
  env.X_LOCALE_API_KEY = 'invalid-ñ';
  const message = await run(1, 'status');
  assert.match(message, /printable ASCII/);
  assert.doesNotMatch(message, /invalid-ñ/);
  env.X_LOCALE_API_KEY = 'valid';
  await run(1, 'pull', '--locales', 'en,../other');
  assert.ok(!existsSync(file(index)));
  assert.match(read('locales/en.json'), /nested/);
});

test('invalid import responses force full recovery and explicit rejections leave previous marker alone', async (t) => {
  const { answer, run, write, file, api, read } = await workspace(t);
  api.data.en = {};
  write('locales/en.json', '{"title":"One"}');
  await run(0, 'push');
  const before = read(index);
  write('locales/en.json', '{"title":"Two"}');
  api.result = { created: true, updated: 0 };
  assert.match(await answer(1, 'y', 'push'), /invalid import result/);
  assert.ok(existsSync(file(pending)));
  api.code = 409;
  api.result = { detail: { message: 'conflict', tombstones: ['title'] } };
  assert.match(await answer(1, 'y', 'push'), /Tombstones: title/);
  assert.ok(existsSync(file(pending)));
  assert.equal(read(index), before);
  assert.equal(api.calls.at(-1).query.partial, 'true');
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

test('a partial sync compares the base locale separately and leaves source intact', async (t) => {
  const { answer, api, read, write } = await workspace(t);
  write('locales/en.json', '{"title":"Different"}');
  api.skipImport = true;
  const summary = await answer(1, 'y', 'sync', '--locales', 'ja');
  assert.match(summary, /Source text differs/);
  assert.match(read('locales/en.json'), /Different/);
  assert.deepEqual(
    api.calls.filter((c) => c.path.endsWith('/export')).map((c) => c.query.locale),
    ['en', 'ja', 'ja', 'en'],
  );
});

test('failed sync verification protects local edits on subsequent sync and pull', async (t) => {
  const { answer, api, run, read, write, file } = await workspace(t);
  await run(0, 'pull');
  const before = read(index);
  const edit = '{"title":"Edited locally"}';
  write('locales/en.json', edit);
  api.skipImport = true;
  const failed = await answer(5, 'y', 'sync', '--detailed-exit-codes');
  assert.match(failed, /differs after upload/);
  assert.match(failed, /Push completed/);
  api.skipImport = false;
  await run(5, 'sync', '--json');
  await run(5, 'pull', '--json');
  assert.equal(read('locales/en.json'), edit);
  assert.equal(read(index), before);
  assert.ok(existsSync(file(pending)));
  assert.equal(api.data.en.title, 'Hello');
  await answer(0, 'y', 'sync', '--force');
  assert.equal(api.data.en.title, 'Edited locally');
  assert.ok(!existsSync(file(pending)));
  assert.match(await run(0, 'push'), /Nothing to push/);
});

test('sync can still download unrelated remote edits while verifying an upload', async (t) => {
  const { answer, api, run, read, write } = await workspace(t);
  api.data.en.other = 'Original';
  await run(0, 'pull');
  write('locales/en.json', '{"title":"Edited locally","other":"Original"}');
  api.data.en.other = 'Remote edit';
  await answer(0, 'y', 'sync');
  assert.deepEqual(JSON.parse(read('locales/en.json')), {
    title: 'Edited locally',
    other: 'Remote edit',
  });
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
    await run(3, 'sync', '--dry-run', '--force', '--json');
    rmSync(dir, { recursive: true });
  }
  assert.equal(api.calls.length, 1);
  assert.ok(!existsSync(file(index)));
});

test('duplicate JSON keys block uploads and make pulls require consent', async (t) => {
  const { answer, api, run, read, write } = await workspace(t);
  for (const key of ['title', 'ti\\u0074le']) {
    const text = '{"title":"Unsaved","' + key + '":"Hello",}';
    write('locales/en.json', text);
    assert.match(await run(3, 'push', '--force', '--json'), /duplicate.*title/i);
    await run(3, 'sync', '--json');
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
  await answer(0, 'y', 'push');
  assert.deepEqual(api.data.en, valid);
});

test('blank output paths and missing values cannot redirect writes or consume --dry-run', async (t) => {
  const { api, run, file, read } = await workspace(t);
  const original = read(config);
  for (const value of ['', '   ', '--dry-run', '--force']) {
    assert.match(await run(2, 'pull', '--output-dir', value, '--json'), /output-dir/);
    await run(2, 'init', '-y', '-o', value, '--json');
  }
  await run(2, 'sync', '--output-dir=', '--json');
  await run(2, 'push', '--output-dir', '--dry-run');
  assert.equal(read(config), original);
  assert.equal(api.calls.length, 1);
  for (const path of ['en.json', '--dry-run', '--force', '.x-locale/workspace.lock'])
    assert.ok(!existsSync(file(path)));
  await run(0, 'pull', '--output-dir', './--dry-run');
  assert.ok(existsSync(file('--dry-run/en.json')));
});

test('public pulls prune unpublished translations in linked module directories', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  mkdirSync(file('locales/_store/auth'), { recursive: true });
  symlinkSync('_store/auth', file('locales/auth'));
  api.published = { modules: { auth: api.data }, manifest: { modules: ['auth'] } };
  const args = ['pull', '--stage', 'public', '--locales', 'ja'];
  await run(0, ...args);
  assert.match(read('locales/auth/ja.json'), /こんにちは/);
  api.published = { modules: {}, manifest: { modules: [] } };
  const preview = JSON.parse(await run(0, ...args, '--dry-run', '--json'));
  assert.ok(preview.changes.some((c) => c.action === 'delete' && c.locale === 'ja'));
  write('locales/auth/ja.json', '{"title":"Local edit"}');
  await run(5, ...args, '--json');
  assert.match(read('locales/auth/ja.json'), /Local edit/);
  write('locales/auth/ja.json', JSON.stringify(api.data.ja));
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
  await run(5, 'pull', '--stage', 'public', '--locales', 'ja', '--force', '--json');
  assert.match(read('outside/ja.json'), /Unrelated/);
  assert.ok(!existsSync(file('locales/manifest.json')));
});

test('a visible backing folder retains the linked module history when pruning', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  mkdirSync(file('locales/storage'));
  symlinkSync('storage', file('locales/auth'));
  write('locales/storage/en.json', '{"title":"Local source"}');
  api.published = { modules: { auth: api.data }, manifest: { modules: ['auth'] } };
  const args = ['pull', '--stage', 'public', '--locales', 'ja'];
  await run(0, ...args);
  api.published = { modules: {}, manifest: { modules: [] } };
  await run(0, ...args);
  assert.ok(!existsSync(file('locales/storage/ja.json')));
  assert.match(read('locales/auth/en.json'), /Local source/);
});

test('linked modules including _unassigned cannot prune the output root', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  write('locales/ja.json', '{"title":"Unrelated"}');
  api.published = { modules: {}, manifest: { modules: [] } };
  for (const slug of ['_unassigned', 'auth']) {
    const dir = file('locales/' + slug);
    symlinkSync('.', dir);
    await run(5, 'pull', '--stage', 'public', '--locales', 'ja', '--force', '--json');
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
  await run(5, 'pull', '--stage', 'public', '--locales', 'ja', '--force', '--json');
  assert.match(read('locales/_shared/ja.json'), /Local edit/);
});

test('a dangling module link cannot claim an unreachable file through ..', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  mkdirSync(file('locales/_private'));
  write('locales/_private/ja.json', '{"title":"Private"}');
  const args = ['pull', '--stage', 'public', '--locales', 'ja', '--force', '--json'];
  for (const slug of ['auth', '_unassigned']) {
    const dir = file('locales/' + slug);
    symlinkSync('missing/../_private', dir);
    assert.ok(!existsSync(dir));
    api.published = { modules: {}, manifest: { modules: [] } };
    await run(5, ...args);
    api.published = slug === 'auth'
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
  await run(0, 'pull', '--stage', 'public', '--locales', 'ja', '--force');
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
  await run(0, 'pull', '--stage', 'public', '--locales', 'ja');
  assert.ok(!existsSync(file('locales/old/ja.json')));
  assert.match(read('locales/auth/en.json'), /Local source/);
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
  const message = await run(1, 'status');
  assert.match(message, /Duplicate YAML key/);
  assert.doesNotMatch(message, /explicit|private/);
});

test('an old index triggers live comparison without uploading an empty modular catalog', async (t) => {
  const { run, file, write, api, read } = await workspace(t, 'modular');
  mkdirSync(file('locales/auth'));
  write('locales/auth/en.json', '{}');
  write(index, '{"version":1,"entries":{}}');
  await run(0, 'push');
  assert.match(api.calls.at(-1).path, /export$/);
  assert.ok(!api.calls.some(c => c.body));
  assert.equal(JSON.parse(read(index)).version, 1);
  assert.match(await run(0, 'push'), /Nothing to push/);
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

test('a target-only pull refuses a symlink to the unselected base', async (t) => {
  const { run, read, file } = await workspace(t);
  await run(0, 'pull');
  const source = read('locales/en.json');
  const previous = read(index);
  rmSync(file('locales/ja.json'));
  symlinkSync('en.json', file('locales/ja.json'));
  await run(1, 'pull', '--locales', 'ja');
  assert.equal(read('locales/en.json'), source);
  assert.equal(read(index), previous);
  assert.ok(!existsSync(file(pending)));
});

test('invalid locale selectors cannot prune unrelated JSON', async (t) => {
  const { api, run, read, write, file } = await workspace(t);
  write('locales/package.json', '{"name":"translations"}');
  write('locales/en.json', '{"title":"Keep"}');
  assert.match(await run(1, 'pull', '--locales', 'en,package'), /Invalid locale/);
  assert.match(await run(1, 'sync', '--locales', 'en,package'), /Invalid locale/);
  assert.equal(api.calls.length, 1);
  assert.equal(read('locales/package.json'), '{"name":"translations"}');
  assert.equal(read('locales/en.json'), '{"title":"Keep"}');
  assert.ok(!existsSync(file(index)));
});

test('duplicate YAML merges fail before choosing a stage', async (t) => {
  const { api, run, write, read } = await workspace(t);
  write(config, read(config).replace('stage: draft', '<<: {stage: draft}\n<<: {stage: public}'));
  assert.match(await run(1, 'pull'), /Duplicate YAML key/);
  assert.equal(api.calls.length, 1);
});

test('one YAML merge supplies a public stage without an explicit override', async (t) => {
  const { api, run, write, read } = await workspace(t);
  write(
    config,
    read(config).replace('stage: draft', 'defaults: &defaults {stage: public}\n<<: *defaults'),
  );
  await run(0, 'pull');
  assert.equal(api.calls[1].query.stage, 'public');
});

test('unsupported YAML tags fail before HTTP and never print the tag contents', async (t) => {
  const { api, run, write, read } = await workspace(t);
  const original = read(config);
  for (const item of [
    'defaults: &defaults {stage: public}\n? !!merge [<<]\n: *defaults',
    'api_key: !private-tag',
    '? [private-tag]\n: unexpected',
  ]) {
    write(config, original.replace('stage: draft', item));
    const output = await run(1, 'pull');
    assert.match(output, /Invalid YAML.*line/);
    assert.doesNotMatch(output, /private-tag|YAMLWarning/);
    assert.equal(api.calls.length, 1);
  }
});

test('a modular manifest and target files cannot replace an unselected base', async (t) => {
  const { api, file, read, run, write } = await workspace(t, 'modular');
  api.data = {
    modules: { auth: { ja: { title: 'Translation' } } },
    unassigned: { ja: {} },
    manifest: { modules: ['auth'], locales: ['ja'], base_language: 'en' },
  };
  mkdirSync(file('locales/auth'));
  write('locales/auth/en.json', '{"title":"Source"}');
  symlinkSync('auth/en.json', file('locales/manifest.json'));
  assert.match(await run(1, 'pull', '--locales', 'ja'), /unselected locale/);
  assert.ok(!existsSync(file('locales/auth/ja.json')));
  rmSync(file('locales/manifest.json'));
  rmSync(file('locales/auth/en.json'));
  write('locales/auth/stored.json', '{"title":"Source"}');
  for (const code of ['en', 'ja']) symlinkSync('stored.json', file('locales/auth/' + code + '.json'));
  assert.match(await run(1, 'pull', '--locales', 'ja'), /unselected locale/);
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

test('empty selections and irrelevant push flags fail before HTTP or locking', async (t) => {
  const { run, api, file } = await workspace(t);
  for (const cmd of ['pull', 'sync', 'status', 'diff'])
    for (const input of ['', '  ', ' , , '])
      assert.match(await run(2, cmd, '--locales', input), /No locales specified/);
  await run(2, 'push', '--stage', 'public');
  await run(2, 'push', '--locales', 'ja');
  await run(2, 'status', '--all', '--locales', 'ja');
  assert.equal(api.calls.length, 1);
  assert.ok(!existsSync(file('.x-locale/workspace.lock')));
});

test('public sync protects drafts through the next push and public pull needs consent', async (t) => {
  const { answer, api, run, read, write } = await workspace(t);
  await run(0, 'pull');
  api.published = structuredClone(api.data);
  write('locales/en.json', '{"title":"New draft"}');
  await answer(0, 'y', 'sync', '--stage', 'public', '--force');
  assert.equal(JSON.parse(read('locales/en.json')).title, 'New draft');
  assert.equal(api.data.en.title, 'New draft');
  assert.match(await run(0, 'push'), /Nothing to push/);
  assert.match(await run(1, 'pull', '--stage', 'public'), /--force/);
  await run(0, 'pull', '--stage', 'public', '--targets-only');
  assert.equal(JSON.parse(read('locales/en.json')).title, 'New draft');
  await run(0, 'pull', '--stage', 'public', '--force');
  assert.equal(JSON.parse(read('locales/en.json')).title, 'Hello');
  assert.match(await run(1, 'push'), /interactive terminal/);
  assert.equal(api.data.en.title, 'New draft');
});

test('retired locales are pruned consistently, empty target selection never widens', async (t) => {
  const { run, api, file, write, read } = await workspace(t);
  write('locales/en.json', '{"title":"Protected"}');
  for (const selection of ['fr', 'fr,ja']) {
    write('locales/fr.json', '{"old":"value"}');
    assert.match(await run(1, 'pull', '--locales', selection), /--force/);
    await run(0, 'pull', '--locales', selection, '--force');
    assert.ok(!existsSync(file('locales/fr.json')));
  }
  await run(0, 'pull', '--targets-only', '--locales', 'en');
  assert.match(read('locales/en.json'), /Protected/);
  assert.ok(!api.calls.some((c) => c.query.locale === 'fr'));
});

test('three-way status, diff, conflict safety, convergence and target-only differences', async (t) => {
  const { answer, run, api, write, read } = await workspace(t);
  await run(0, 'pull');
  api.data.en.title = 'Remote';
  const status = JSON.parse(await run(1, 'status', '--json'));
  assert.deepEqual([status.summary.push, status.summary.pull, status.summary.conflicts], [0, 1, 0]);
  assert.match(await run(0, 'push'), /Nothing to push/);
  write('locales/en.json', '{"title":"Local"}');
  const diff = JSON.parse(await run(5, 'diff', '--json'));
  assert.equal(diff.changes[0].previous, 'Hello');
  assert.equal(diff.changes[0].local, 'Local');
  assert.equal(diff.changes[0].remote, 'Remote');
  for (const cmd of ['push', 'sync']) assert.match(await run(1, cmd), /Conflict/);
  assert.ok(!api.calls.some((c) => c.body));
  await run(1, 'push', '--force');
  await answer(0, 'y', 'push');
  assert.equal(api.data.en.title, 'Local');
  write('locales/ja.json', '{"title":"Edited"}');
  await run(0, 'status');
  assert.match(await run(1, 'status', '--locales', 'ja'), /Edited locally|Local edits/);
  assert.match(await run(1, 'status', '--all'), /ja/);
  assert.match(await run(1, 'pull'), /--force/);
  assert.match(read('locales/ja.json'), /Edited/);
  write('locales/en.json', '{"title":"Both"}');
  api.data.en.title = 'Both';
  await run(0, 'status');
});

test('previews protect malformed files, project the upload and never write state', async (t) => {
  const { run, api, file, read, write } = await workspace(t);
  await run(0, 'pull');
  const before = read(index);
  write('locales/en.json', '{"title":"Edited","new":"New"}');
  write('locales/ja.json', '{bad');
  const report = await run(0, 'sync', '--dry-run');
  assert.match(report, /ja.json/);
  assert.match(report, /malformed/i);
  assert.doesNotMatch(report, /Removed from local files/);
  assert.match(await run(0, 'pull', '--dry-run'), /en.json/);
  await run(1, 'sync');
  assert.equal(read(index), before);
  assert.equal(read('locales/ja.json'), '{bad');
  assert.ok(!existsSync(file(pending)));
  assert.ok(!api.calls.some((c) => c.body && c.query.dry_run !== 'true'));
});

test('first upload requires consent for uncertain text and full upload protects remote edits', async (t) => {
  const { answer, run, api, write } = await workspace(t);
  write('locales/en.json', '{"title":"Local"}');
  assert.match(await run(5, 'push', '--detailed-exit-codes'), /interactive terminal/);
  assert.ok(!api.calls.some((c) => c.body));
  await run(1, 'push', '--force');
  await answer(0, 'y', 'push');
  api.data.en.title = 'Changed elsewhere';
  assert.match(await run(0, 'push', '--full'), /loc pull/);
  assert.equal(api.data.en.title, 'Changed elsewhere');
});

test('version, doctor, config, JSON errors and quiet output are safe for automation', async (t) => {
  const { run, api, write, read } = await workspace(t);
  assert.match(await run(0, '--version'), /Node.*v?\d+\./i);
  assert.match(await run(0, 'version'), /Node/);
  const info = await run(0, 'config', '--json');
  assert.equal(JSON.parse(info).project, 'demo');
  assert.doesNotMatch(info, /test-key/);
  assert.equal(JSON.parse(await run(0, 'doctor', '--json')).command, 'doctor');
  assert.equal(await run(0, 'pull', '--quiet'), '');
  assert.equal(JSON.parse(await run(2, 'pull', '--locales', '', '--json')).error.code, 2);
  api.data.ja = null;
  assert.equal(JSON.parse(await run(4, 'pull', '--json')).error.code, 4);
  write(config, read(config) + 'stage: draft\n');
  assert.equal(JSON.parse(await run(3, 'status', '--json')).error.code, 3);
});

test('reinitialization preserves settings and never forwards a saved key to another origin', async (t) => {
  const { run, read, write, env, api, url } = await workspace(t);
  write(
    config,
    read(config).replace('stage: draft', 'stage: public').replace('manifest: true', 'manifest: false') +
      'api_key: saved-secret\ncustom: keep\n',
  );
  delete env.X_LOCALE_API_KEY;
  const result = await run(0, 'init', '-y');
  assert.match(result, /Git/);
  assert.doesNotMatch(result, /saved-secret/);
  assert.match(read(config), /custom: keep/);
  assert.match(read(config), /stage: public/);
  assert.match(read(config), /manifest: false/);
  assert.match(await run(1, 'init', '-y', '-u', url + '/different'), /API key is required/);
  assert.equal(api.calls.length, 2);
});

test('target conflicts never suggest uploading and previews show both values', async (t) => {
  const { run, api, write } = await workspace(t);
  await run(0, 'pull');
  write('locales/ja.json', '{"title":"Local target"}');
  api.data.ja.title = 'Remote target';
  const output = await run(1, 'status', '--all');
  assert.match(output, /Conflicts/);
  assert.doesNotMatch(output, /loc push/);
  const preview = await run(0, 'pull', '--targets-only', '--dry-run');
  assert.match(preview, /Local target/);
  assert.match(preview, /Remote target/);
  const data = JSON.parse(await run(0, 'pull', '--dry-run', '--json'));
  assert.equal(data.changes.find((c) => c.locale === 'ja').changes[0].remote, 'Remote target');
  await run(0, 'pull', '--targets-only', '--force');
});

test('unsafe paths and invalid filters have distinct detailed exit codes', async (t) => {
  const { run, file, api } = await workspace(t);
  assert.equal(JSON.parse(await run(2, 'pull', '--locales', '../en', '--json')).error.code, 2);
  assert.equal(api.calls.length, 1);
  symlinkSync('en.json', file('locales/ja.json'));
  const output = JSON.parse(await run(5, 'pull', '--targets-only', '--force', '--json'));
  assert.match(output.error.message, /unselected locale/);
  assert.equal(output.error.code, 5);
  assert.equal(output.command, 'pull');
});

test('a separate production export preserves history and hash-only diffs omit previous text', async (t) => {
  const { run, read, file, api } = await workspace(t);
  await run(0, 'pull');
  const before = read(index);
  api.published = { en: { title: 'Public' }, ja: {} };
  await run(0, 'pull', '--stage', 'public', '--output-dir', 'dist');
  assert.equal(read(index), before);
  assert.equal(JSON.parse(read('dist/en.json')).title, 'Public');
  assert.equal(read('.x-locale/history/.gitignore').trim(), '*');
  const { readdirSync } = await import('node:fs');
  for (const name of readdirSync(file('.x-locale/history')).filter((n) => n.endsWith('.json')))
    assert.equal(statSync(file('.x-locale/history/' + name)).mode & 0o777, 0o600);
  rmSync(file('.x-locale/history'), { recursive: true });
  api.data.en.title = 'Changed remotely';
  const change = JSON.parse(await run(1, 'diff', '--json')).changes[0];
  assert.equal(change.kind, 'pull');
  assert.ok(!('previous' in change));
  await run(0, 'pull');
  assert.equal(JSON.parse(read('locales/en.json')).title, 'Changed remotely');
});

test('interactive overwrite prompts default to no and accept explicit confirmation', async (t) => {
  const { read, write, answer } = await workspace(t);
  write('locales/en.json', '{"title":"Edited"}');
  await answer(1, '', 'pull', '--stage', 'public');
  assert.match(read('locales/en.json'), /Edited/);
  await answer(0, 'y', 'pull', '--stage', 'public');
  assert.match(read('locales/en.json'), /Hello/);
});

test('a locally deleted key with a newer remote edit is a conflict even with hash-only history', async (t) => {
  const { api, run, file, write, read } = await workspace(t);
  await run(0, 'pull');
  rmSync(file('.x-locale/history'), { recursive: true });
  write('locales/en.json', '{}');
  api.data.en.title = 'Updated elsewhere';
  const diff = JSON.parse(await run(5, 'diff', '--json'));
  assert.equal(diff.changes[0].kind, 'conflict');
  await run(5, 'pull', '--json');
  assert.equal(read('locales/en.json'), '{}');
});

test('public-only keys are never silently recreated in the draft after a public pull', async (t) => {
  const { api, run, write } = await workspace(t);
  api.published = { en: { old_name: 'Live' }, ja: {} };
  await run(0, 'pull', '--stage', 'public');
  assert.match(await run(1, 'push'), /Missing on draft/);
  assert.ok(!api.calls.some((c) => c.body));
  write('locales/en.json', '{"old_name":"Live","new":"New"}');
  const result = JSON.parse(await run(5, 'push', '--json'));
  assert.deepEqual(result.selection.uploaded, ['new']);
  assert.deepEqual(JSON.parse(await run(5, 'push', '--json')).selection.blocked, ['old_name']);
  assert.deepEqual(api.data.en, { title: 'Hello', new: 'New' });
});

test('config hides credentials in invalid review URLs and uses the effective environment override', async (t) => {
  const { run, read, write, env } = await workspace(t);
  const original = read(config);
  write(config, original + 'web_url: https://user:review-url-test-secret@host\n');
  const output = await run(0, 'config', '--json');
  assert.equal(JSON.parse(output).config.web_url, null);
  assert.doesNotMatch(output, /review-url-test-secret/);
  write(config, original);
  env.XLOCALE_WEB_URL = 'https://app.example.org/';
  assert.equal(JSON.parse(await run(0, 'config', '--json')).config.web_url, 'https://app.example.org');
});

test('switching stages uses the selected snapshot for diff and protects latest local edits on pull', async (t) => {
  const { run, api, write } = await workspace(t);
  api.published = { en: { title: 'Live' }, ja: { title: 'Published' } };
  await run(0, 'pull');
  await run(0, 'pull', '--stage', 'public', '--targets-only');
  api.data.ja.title = 'New draft';
  const diff = JSON.parse(await run(5, 'diff', '--locales', 'ja', '--json'));
  assert.equal(diff.changes[0].previous, 'こんにちは');
  write('locales/ja.json', '{"title":"Local after public"}');
  await run(1, 'pull', '--locales', 'ja');
});

test('sync shares a draft snapshot for conflict checks and pull projection', async (t) => {
  const { run, api, write } = await workspace(t);
  await run(0, 'pull');
  write('locales/en.json', '{"title":"Edited"}');
  api.calls.length = 0;
  await run(0, 'sync', '--dry-run');
  const exports = api.calls.filter((c) => c.path.endsWith('/export'));
  assert.equal(exports.length, 1);
  assert.equal(exports[0].query.locale, undefined);
});

test('an edit during upload invalidates consent before any download writes', async (t) => {
  const { api, run, write, read } = await workspace(t);
  await run(0, 'pull');
  write('locales/en.json', '{"title":"Hello","added":"Source upload"}');
  write('locales/ja.json', '{first broken file');
  api.onImport = () => write('locales/ja.json', '{second broken file');
  const output = JSON.parse(await run(5, 'sync', '--force', '--json'));
  assert.equal(output.partial, true);
  assert.match(output.error.message, /changed.*ja.json/);
  assert.equal(api.data.en.added, 'Source upload');
  assert.equal(read('locales/ja.json'), '{second broken file');
  assert.equal(read('locales/en.json'), '{"title":"Hello","added":"Source upload"}');
});

test('bare invocation shows usage instead of an internal Commander error', async () => {
  const result = await execute(process.execPath, [bin]).catch((error) => error);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /Usage: loc/);
  assert.doesNotMatch(result.stderr, /outputHelp/);
});

test('restoring an older branch requires review even when the index matches the remote', async (t) => {
  const { run, api, answer, read, write, file } = await workspace(t);
  await run(0, 'pull');
  const before = read(index);
  write('locales/en.json', '{"title":"Old branch","new":"New"}');
  for (const args of [['push'], ['push', '--full'], ['sync', '--force']]) {
    const blocked = JSON.parse(await run(5, ...args, '--json'));
    assert.equal(blocked.overwrites[0].remote, 'Hello');
    assert.equal(blocked.overwrites[0].local, 'Old branch');
  }
  const cancelled = await answer(1, '', 'push');
  assert.match(cancelled, /Remote\s+"Hello"/);
  assert.match(cancelled, /Local\s+"Old branch"/);
  assert.equal(read(index), before);
  assert.ok(!existsSync(file(pending)));
  assert.ok(!api.calls.some((call) => call.body));
  await answer(0, 'yes', 'push');
  assert.deepEqual(api.calls.at(-1).body.expected_sources, {
    title: expectedSource(JSON.parse(before).entries.title),
    new: null,
  });
  assert.deepEqual(api.data.en, { title: 'Old branch', new: 'New' });
});

test('a reviewed conflict uses the live draft hash and rejects races without writing files', async (t) => {
  const { api, run, answer, write, read, file } = await workspace(t);
  await run(0, 'pull');
  const before = read(index);
  api.data.en.title = 'New remote';
  write('locales/en.json', '{"title":"Local"}');
  api.code = 409;
  api.result = { detail: { message: 'Draft changed', conflicts: [{ key: 'title' }] } };
  const output = await answer(5, 'y', 'sync', '--detailed-exit-codes');
  assert.match(output, /Previous\s+"Hello"/);
  assert.match(output, /Conflict: "title"/);
  const { createHash } = await import('node:crypto');
  assert.equal(
    api.calls.at(-1).body.expected_sources.title.source_hash,
    createHash('sha256').update('New remote').digest('hex'),
  );
  assert.equal(read(index), before);
  assert.equal(read('locales/en.json'), '{"title":"Local"}');
  assert.ok(!existsSync(file(pending)));
});

test('unsupported checked imports never fall back to a legacy write', async (t) => {
  const { api, run, write, file } = await workspace(t);
  api.code = 404;
  write('locales/en.json', '{"new":"New"}');
  assert.match(await run(4, 'push', '--json'), /upgrade the backend/);
  assert.deepEqual(
    api.calls.filter((call) => call.body).map((call) => call.path),
    ['/api/projects/demo/strings/import/checked'],
  );
  assert.ok(!existsSync(file(index)));
  assert.ok(!existsSync(file(pending)));
});

test('container pull downloads every project locale and force only replaces local files', async (t) => {
  const { api, run, write, read } = await workspace(t);
  api.state.locales.push('fr');
  api.data.fr = { title: 'Bonjour' };
  write(config, read(config).replace(/^locales:.*(?:\n  - .*)*/m, 'locales: []'));
  await run(0, 'pull');
  for (const [locale, data] of Object.entries(api.data))
    assert.deepEqual(JSON.parse(read('locales/' + locale + '.json')), data);
  write('locales/fr.json', '{"title":"Old"}');
  await run(0, 'pull', '--force');
  assert.deepEqual(JSON.parse(read('locales/fr.json')), api.data.fr);
  assert.ok(!api.calls.some((call) => call.body));
});

test('approve two of five edits, reject bad ranges, and review skipped edits again', async (t) => {
  const { api, run, write, read, answer } = await workspace(t);
  api.data.en = { e: 'E', b: 'B', a: 'A', c: 'C', d: 'D' };
  await run(0, 'pull');
  const before = JSON.parse(read(index)).entries;
  const local = '{"e":"5","b":"2","a":"1","c":"3","d":"4"}';
  write('locales/en.json', local);
  const output = await answer(0, ['0', '6', '3-1', '1,', '1,4', 'y'], 'push');
  assert.equal(output.match(/Invalid selection/g).length, 4);
  assert.equal(output.match(/Apply these changes/g).length, 1);
  assert.match(output, /1\. Overwrite "a"/);
  const call = api.calls.at(-1);
  assert.deepEqual(call.body.strings, { a: '1', d: '4' });
  assert.deepEqual(call.body.expected_sources, { a: expectedSource(before.a), d: expectedSource(before.d) });
  assert.equal(read('locales/en.json'), local);
  const diff = JSON.parse(await run(1, 'diff', '--json'));
  assert.deepEqual(diff.changes.map((d) => d.key), ['b', 'c', 'e']);
  assert.deepEqual(diff.changes.map((d) => d.previous), ['B', 'C', 'E']);
  assert.ok(diff.changes.every((d) => d.classification === 'local_changed'));
  await answer(0, ['1-2,3', 'yes'], 'push');
  assert.deepEqual(api.calls.at(-1).body.strings, { b: '2', c: '3', e: '5' });
  await run(0, 'status');
});

test('default skip uploads new keys only, skip all without creates sends no request', async (t) => {
  const { api, run, write, answer } = await workspace(t);
  await run(0, 'pull');
  write('locales/en.json', '{"title":"Edit","new":"New"}');
  const output = await answer(0, [''], 'push');
  assert.doesNotMatch(output, /Apply these changes/);
  assert.deepEqual(api.calls.at(-1).body.expected_sources, { new: null });
  assert.deepEqual(api.data.en, { title: 'Hello', new: 'New' });
  await answer(0, ['s'], 'push');
  assert.equal(api.calls.filter(c => c.body).length, 1);
});

test('bulk approval never includes conflicts, and deferral preserves their baseline', async (t) => {
  const { api, run, write, read, answer, file } = await workspace(t);
  api.data.en = { a: 'A', b: 'B', c: 'C' };
  await run(0, 'pull');
  const before = read(index);
  api.data.en.b = 'Remote B';
  api.data.en.c = 'Remote C';
  const local = '{"a":"1","b":"2","c":"3","new":"New"}';
  write('locales/en.json', local);
  for (const replies of [['q'], ['a', 'q'], ['a', 'l', ''], ['a', 'l', '', 'n']]) {
    await answer(5, replies, 'push', '--detailed-exit-codes');
    assert.equal(read(index), before);
    assert.ok(!existsSync(file(pending)));
    assert.ok(!api.calls.some(c => c.body));
  }
  const output = await answer(5, ['a', 'a', 'l', '', 'y'], 'push', '--detailed-exit-codes');
  assert.equal(output.match(/Resolve with/g).length, 3);
  assert.match(output, /Deferred conflicts/);
  assert.deepEqual(api.data.en, { a: '1', b: '2', c: 'Remote C', new: 'New' });
  assert.equal(read('locales/en.json'), local);
  const diff = JSON.parse(await run(5, 'diff', '--json'));
  assert.deepEqual(diff.changes.map(d => [d.key, d.previous, d.classification]), [['c', 'C', 'conflict']]);
});

test('mixed known and unverified edits require separate selections after recovery', async (t) => {
  const { api, run, write, read, answer, file } = await workspace(t);
  api.data.en.same = 'Equal';
  await run(0, 'pull');
  write(index, '{broken');
  write('locales/en.json', '{"title":"New","same":"Equal"}');
  const first = await answer(0, ['s'], 'push');
  assert.match(first, /Unverified differences/);
  assert.doesNotMatch(first, /Previous/);
  assert.deepEqual(Object.keys(JSON.parse(read(index)).entries), ['same']);
  write('locales/en.json', '{"title":"New","same":"Changed"}');
  await answer(0, ['a', 's', 'y'], 'push');
  assert.deepEqual(api.calls.at(-1).body.strings, { same: 'Changed' });
  write(pending, '');
  api.data.en.title = 'New';
  const imports = api.calls.filter(c => c.body).length;
  await run(0, 'push');
  assert.ok(!existsSync(file(pending)));
  assert.equal(api.calls.filter(c => c.body).length, imports);
  await run(0, 'status');
});

test('block pending, tombstoned and missing keys while preserving remote edits and local deletions', async (t) => {
  const { api, run, write, read } = await workspace(t);
  api.data.en = { a: 'A', b: 'B', c: 'C', d: 'D', e: 'E' };
  await run(0, 'pull');
  const before = read(index);
  api.data.en = { d: 'New D', e: 'E' };
  api.state.pending_remove = ['a'];
  api.state.tombstones = ['b'];
  write('locales/en.json', '{"a":"Edit","b":"B","c":"Edit","d":"D","f":"F"}');
  const preview = JSON.parse(await run(5, 'push', '--dry-run', '--json'));
  assert.deepEqual(preview.selection.uploaded, []);
  assert.equal(read(index), before);
  const pushed = JSON.parse(await run(5, 'push', '--json'));
  assert.deepEqual(pushed.selection.blocked, ['a', 'b', 'c']);
  assert.deepEqual(pushed.selection.remote_only, ['d']);
  assert.deepEqual(pushed.selection.removed_locally, ['e']);
  assert.deepEqual(pushed.selection.uploaded, ['f']);
  assert.deepEqual(api.data.en, { d: 'New D', e: 'E', f: 'F' });
  assert.deepEqual(api.calls.at(-1).body.expected_sources, { f: null });
  const after = JSON.parse(read(index)).entries;
  delete after.f;
  assert.deepEqual(after, JSON.parse(before).entries);
  const status = JSON.parse(await run(5, 'status', '--json'));
  assert.deepEqual(status.changes.map(d => d.classification),
    ['pending_remove', 'tombstone', 'remote_deleted', 'remote_changed', 'local_deleted']);
});

test('sync downloads targets only when edits are skipped even with force or source-only scope', async (t) => {
  const { api, run, write, read, answer } = await workspace(t);
  await run(0, 'pull');
  api.data.ja.title = 'Updated';
  const local = '{"title":"Not selected","new":"New"}';
  write('locales/en.json', local);
  assert.match(await answer(0, ['s'], 'sync', '--force'), /targets only/);
  assert.equal(read('locales/en.json'), local);
  assert.equal(JSON.parse(read('locales/ja.json')).title, 'Updated');
  assert.equal(api.data.en.title, 'Hello');
  assert.equal(api.data.en.new, 'New');
  api.data.ja.title = 'Again';
  assert.match(await answer(0, ['s'], 'sync', '--locales', 'en'), /Skipping download/);
  assert.equal(JSON.parse(read('locales/ja.json')).title, 'Updated');
  api.data.en.title = 'Remote';
  await answer(5, ['s'], 'sync', '--force', '--detailed-exit-codes');
  assert.equal(read('locales/en.json'), local);
  assert.equal(JSON.parse(read('locales/ja.json')).title, 'Again');
});

test('module-scoped blocks follow duplicate policy and preserve slash-containing keys', async (t) => {
  const { api, run, write, file } = await workspace(t, 'modular');
  mkdirSync(file('locales/auth'));
  api.state.pending_remove = ['home/menu/title'];
  api.state.tombstones = ['auth/old'];
  write('locales/auth/en.json', '{"menu/title":"Other","old":"Old","ok":"Safe"}');
  const preview = JSON.parse(await run(5, 'push', '--dry-run', '--json'));
  assert.deepEqual(preview.selection.blocked, ['auth/menu/title', 'auth/old']);
  assert.deepEqual(api.calls.at(-1).body.modules, { auth: { en: { ok: 'Safe' } } });
  api.state.allow_duplicate_keys = true;
  const result = JSON.parse(await run(5, 'push', '--json'));
  assert.deepEqual(result.selection.blocked, ['auth/old']);
  assert.deepEqual(api.calls.at(-1).body.expected_sources, { 'auth/menu/title': null, 'auth/ok': null });
});

test('unexpected success counts leave the index pending for live reconciliation', async (t) => {
  const { api, run, read, file, write } = await workspace(t);
  await run(0, 'pull');
  const before = read(index);
  api.result = { created: 0, updated: 0 };
  write('locales/en.json', '{"title":"Hello","extra":"Extra"}');
  const result = JSON.parse(await run(4, 'push', '--json'));
  assert.deepEqual(result.selection.uploaded, []);
  assert.equal(read(index), before);
  assert.ok(existsSync(file(pending)));
  await run(0, 'push');
  assert.ok(!existsSync(file(pending)));
  assert.equal(api.calls.filter(c => c.body).length, 1);
});

test('interruption recovery retains deletion evidence when private history is missing', async (t) => {
  const { api, run, write, read, file } = await workspace(t);
  await run(0, 'pull');
  const prior = JSON.parse(read(index)).entries.title;
  rmSync(file('.x-locale/history'), { recursive: true });
  write(pending, '');
  api.data.en = {};
  write('locales/en.json', '{"title":"Earlier branch","new":"New"}');
  await run(5, 'push', '--json');
  assert.equal(JSON.parse(read(index)).entries.title, prior);
  assert.ok(!existsSync(file(pending)));
  const retry = JSON.parse(await run(5, 'push', '--json'));
  assert.deepEqual(retry.selection.blocked, ['title']);
  assert.deepEqual(api.data.en, { new: 'New' });
  assert.equal(api.calls.filter(c => c.body).length, 1);
});

test('uploads require a versioned export and complete draft identities before review', async (t) => {
  const { api, run, write, file } = await workspace(t);
  write('locales/en.json', '{"title":"Edit","extra":"Extra"}');
  api.noVersions = true;
  assert.match(await run(4, 'push', '--json'), /upgrade the backend/);
  api.noVersions = false;
  for (const entry of [
    undefined,
    null,
    {},
    { ...version, string_id: 'bad' },
    { ...version, source_revision: 0 },
    { ...version, source_revision: 1.5 },
  ]) {
    api.versions = { title: entry };
    assert.match(await run(4, 'push', '--json'), /invalid source version/);
  }
  assert.ok(!api.calls.some((call) => call.body));
  assert.ok(!existsSync(file(pending)));
  assert.ok(!existsSync(file(index)));
});

for (const command of ['push', 'sync']) {
  test(command + ' rejects a changed source during approval before any writes', async (t) => {
    const { api, run, read, write, answer, file } = await workspace(t);
    await run(0, 'pull');
    const before = read(index);
    const target = read('locales/ja.json');
    api.data.ja.title = 'Updated';
    for (const change of ['edit', 'remove', 'malformed', 'config']) {
      write('locales/en.json', '{"title":"Reviewed","fresh":"Extra"}');
      api.onConfirm = () => {
        if (change === 'config') write(config, read(config) + '# Switched branch\n');
        else if (change === 'remove') rmSync(file('locales/en.json'));
        else write('locales/en.json', change === 'edit' ? '{"title":"Newer edit"}' : '{bad');
      };
      const output = await answer(5, 'y', command, '--force', '--detailed-exit-codes');
      assert.match(output, /changed during review/);
      assert.equal(read(index), before);
      assert.equal(read('locales/ja.json'), target);
      assert.ok(!existsSync(file(pending)));
      assert.ok(!api.calls.some((call) => call.body));
    }
  });
}

test('switching modular branches while reviewing invalidates the local file set', async (t) => {
  const { api, file, write, answer } = await workspace(t, 'modular');
  api.data = {
    modules: { home: api.data },
    unassigned: { en: {}, ja: {} },
    manifest: { modules: ['home'], locales: ['en', 'ja'], base_language: 'en' },
  };
  mkdirSync(file('locales/home'));
  write('locales/home/en.json', '{"title":"Review"}');
  api.onConfirm = () => {
    mkdirSync(file('locales/new'));
    write('locales/new/en.json', '{"title":"Another module"}');
  };
  assert.match(await answer(5, 'y', 'push', '--detailed-exit-codes'), /changed during review/);
  assert.ok(!api.calls.some((call) => call.body));
});
