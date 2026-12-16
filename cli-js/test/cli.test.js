import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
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

async function workspace(t, layout = 'flat') {
  const cwd = mkdtempSync(join(tmpdir(), 'loc-test-'));
  const file = (name) => join(cwd, name);
  const read = (name) => readFileSync(file(name), 'utf8');
  const write = (name, text) => writeFileSync(file(name), text);
  const state = { base_language: 'en', locales: ['en', 'ja'], layout, pending_remove: [], tombstones: [] };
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
    api.calls.push({ path: url.pathname, query, headers: req.headers, body: raw && JSON.parse(raw) });
    const project = '/api/projects/demo/';
    let body;
    if (url.pathname === '/api/bootstrap')
      body = { slug: 'demo', layout, base_language: 'en', target_languages: ['ja'] };
    else if (url.pathname === project + 'sync-state') body = { stage: query.stage, ...state };
    else if (url.pathname === project + 'export')
      body = query.locale && layout === 'flat' ? { [query.locale]: api.data[query.locale] } : api.data;
    else if (url.pathname === project + 'strings/import') {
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
    const result = await execute(process.execPath, [bin, ...args], { cwd, env, timeout: 10000 }).catch(
      (error) => error,
    );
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

test('delta push uses Python index, preserves strings, checks draft and never deletes orphans', async (t) => {
  const { api, run, file, write, read, url } = await workspace(t);
  write('locales/en.json', '{"title":"Hello","__proto__":"  ,}", "empty":"",}');
  await run(0, 'push', '--dry-run');
  assert.equal(existsSync(file(index)), false);
  assert.equal(api.calls.at(-1).body.strings.__proto__, '  ,}');
  assert.match(await run(0, 'push'), /Review: .*\/projects\/demo\/batches\/batch/);
  const stored = JSON.parse(read(index));
  assert.equal(stored.version, 2);
  assert.equal(stored.api_origin, url);
  assert.equal(stored.entries.title, '185f8db32271fe25f561a6fc938b2e264306ec304eda518007d1764826381969');
  assert.match(await run(0, 'push', '--stage', 'public'), /Nothing to push/);
  assert.equal(api.calls.at(-1).query.stage, 'draft');
  write('locales/en.json', '{"title":"New"}');
  assert.match(await run(0, 'push'), /Removed locally/);
  assert.deepEqual(api.calls.at(-1).body, { strings: { title: 'New' }, base_language: 'en' });
  assert.equal(api.calls.at(-1).query.partial, 'true');
  assert.equal(JSON.parse(read(index)).entries.empty, stored.entries.empty);
  api.state.pending_remove = ['title'];
  assert.match(await run(1, 'sync'), /Restore them/);
  assert.match(api.calls.at(-1).path, /sync-state$/);
  assert.match(await run(1, 'push', '--full'), /Pending remove/);
});

test('async failure, timeout, recovery and successful polling', async (t) => {
  const { api, run, file, env, write } = await workspace(t);
  write('locales/en.json', '{"title":"a"}');
  api.job = { status: 'failed', result: { error: { status_code: 409, detail: { message: 'rejected' } } } };
  assert.match(await run(1, 'push'), /rejected/);
  assert.ok(!existsSync(file(pending)));
  env.X_LOCALE_JOB_TIMEOUT = '0';
  api.job = { status: 'running' };
  assert.match(await run(1, 'push'), /still running/);
  assert.ok(existsSync(file(pending)));
  api.job = { status: 'completed', result: { ...api.result, dry_run: false } };
  assert.match(await run(0, 'push'), /full push/);
  assert.ok(!existsSync(file(pending)));
  assert.ok(existsSync(file(index)));
});

test('pull scope, index, status, sync and incomplete exports', async (t) => {
  const { api, run, file, read, write } = await workspace(t);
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
  assert.match(await run(0, 'sync'), /Sync summary/);
  await run(0, 'pull', '--stage', 'public');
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
  await run(0, 'pull');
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

test('legacy workspace lock blocks mutations but allows dry runs', async (t) => {
  const { run, write, file } = await workspace(t);
  write('locales/en.json', '{}');
  const { openSync, closeSync } = await import('node:fs');
  const fd = openSync(file('.x-locale/workspace.lock'), 'a+');
  t.after(() => closeSync(fd));
  execFileSync('python3', ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX)'], {
    stdio: ['ignore', 'ignore', 'inherit', fd],
  });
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
  const { run, write, file, api, read } = await workspace(t);
  write('locales/en.json', '{"title":"One"}');
  await run(0, 'push');
  const before = read(index);
  write('locales/en.json', '{"title":"Two"}');
  api.result = { created: true, updated: 0 };
  assert.match(await run(1, 'push'), /invalid import result/);
  assert.ok(existsSync(file(pending)));
  api.code = 409;
  api.result = { detail: { message: 'conflict', tombstones: ['title'] } };
  assert.match(await run(1, 'push'), /Tombstones: title/);
  assert.ok(existsSync(file(pending)));
  assert.equal(read(index), before);
  assert.equal(api.calls.at(-1).query.partial, undefined);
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
  const { api, run, read, write } = await workspace(t);
  write('locales/en.json', '{"title":"Different"}');
  const summary = await run(1, 'sync', '--locales', 'ja');
  assert.match(summary, /Source text differs/);
  assert.match(read('locales/en.json'), /Different/);
  assert.deepEqual(
    api.calls.filter((c) => c.path.endsWith('/export')).map((c) => c.query.locale),
    ['ja', 'en'],
  );
});

test('existing Python YAML supports merge defaults and secret keys never appear in errors', async (t) => {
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

test('an old index forces a full import, including an empty modular catalog', async (t) => {
  const { run, file, write, api, read } = await workspace(t, 'modular');
  mkdirSync(file('locales/auth'));
  write('locales/auth/en.json', '{}');
  write(index, '{"version":1,"entries":{}}');
  await run(0, 'push');
  const call = api.calls.at(-1);
  assert.equal(call.query.partial, undefined);
  assert.deepEqual(call.body.modules, { auth: { en: {} } });
  assert.equal(JSON.parse(read(index)).version, 2);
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

test('HTTP_PROXY accepts host and port without a scheme like Python', async (t) => {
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
