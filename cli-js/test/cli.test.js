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
    else if (url.pathname === project + 'sync-state') body = { stage: query.stage, ...state };
    else if (url.pathname === project + 'export') {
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
        layout === 'flat' &&
        query.dry_run === 'false' &&
        !api.code &&
        !api.job &&
        api.result.dry_run === undefined &&
        typeof api.result.created === 'number'
      )
        api.data.en = { ...api.data.en, ...JSON.parse(raw).strings };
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
    await run(0, 'push', '--output-dir', dir, '--force');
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
  assert.doesNotMatch(read(config), /stage:|locales:/);
  write(config, read(config) + 'manifest: false\n');
  assert.match(await run(1, 'pull'), /Duplicate YAML key/);

  await run(2, 'pull', '--stage', 'invalid');
});

test('delta push uses v2 push index, preserves strings, checks draft and never deletes orphans', async (t) => {
  const { api, run, file, write, read, url } = await workspace(t);
  write('locales/en.json', '{"title":"Hello","__proto__":"  ,}", "empty":"",}');
  await run(0, 'push', '--dry-run');
  assert.equal(existsSync(file(index)), false);
  assert.equal(api.calls.at(-1).body.strings.__proto__, '  ,}');
  assert.equal(api.calls.at(-1).query.partial, 'true');
  assert.ok(!Object.hasOwn(api.calls.at(-1).body.strings, 'title'));
  assert.match(await run(0, 'push'), /Review: .*\/projects\/demo\/batches\/batch/);
  const stored = JSON.parse(read(index));
  assert.equal(stored.version, 2);
  assert.equal(stored.api_origin, url);
  assert.equal(
    stored.entries.title,
    '185f8db32271fe25f561a6fc938b2e264306ec304eda518007d1764826381969',
  );
  await run(2, 'push', '--stage', 'public');
  assert.match(await run(0, 'push'), /Nothing to push/);
  assert.equal(api.calls.at(-1).query.stage, 'draft');
  write('locales/en.json', '{"title":"New"}');
  assert.match(await run(0, 'push'), /Removed locally/);
  assert.deepEqual(api.calls.at(-1).body, { strings: { title: 'New' }, base_language: 'en' });
  assert.equal(api.calls.at(-1).query.partial, 'true');
  assert.equal(JSON.parse(read(index)).entries.empty, stored.entries.empty);
  api.state.pending_remove = ['title'];
  assert.match(await run(1, 'push'), /Restore them/);
  assert.match(api.calls.at(-1).path, /sync-state$/);
  assert.match(await run(1, 'push', '--force'), /Pending remove/);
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
  api.job = { status: 'completed', result: { ...api.result, dry_run: false } };
  assert.match(await run(0, 'push'), /full push/);
  assert.ok(!existsSync(file(pending)));
  assert.ok(existsSync(file(index)));
});

test('pull scope, index and incomplete exports', async (t) => {
  const { api, run, file, read, write } = await workspace(t);
  await run(0, 'pull');
  const before = read(index);
  assert.equal(read('locales/en.json'), '{\n  "title": "Hello"\n}\n');
  write('locales/en.json', '{"title":"Edited","new":"X"}');
  await run(1, 'pull', '--publish');

  assert.equal(read(index), before);
  assert.match(read('locales/en.json'), /Edited/);
  delete api.data.ja;
  assert.match(await run(1, 'pull'), /Invalid server response/);
  assert.match(read('locales/en.json'), /Edited/);
  api.data.ja = {};
  await run(0, 'push');
  await run(0, 'pull', '--publish', '--force');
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

test('invalid import responses force full recovery and explicit rejections leave previous marker alone', async (t) => {
  const { run, write, file, api, read } = await workspace(t);
  api.data.en = {};
  write('locales/en.json', '{"title":"One"}');
  await run(0, 'push');
  const before = read(index);
  write('locales/en.json', '{"title":"Two"}');
  api.result = { created: true, updated: 0 };
  assert.match(await run(1, 'push'), /invalid import result/);
  assert.ok(existsSync(file(pending)));
  api.code = 409;
  api.result = { detail: { message: 'conflict', tombstones: ['title'] } };
  assert.match(await run(1, 'push', '--force'), /Tombstones: title/);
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
    await run(3, 'push', '--dry-run', '--force', '--json');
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
    assert.match(await run(3, 'push', '--force', '--json'), /duplicate.*title/i);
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
  await run(0, 'push');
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

test('after interruption only committed files join the previous pull inventory', async (t) => {
  const ws = await workspace(t);
  const { api, run, file, read, write, env } = ws;
  const { readdirSync } = await import('node:fs');
  api.state.locales = ['en', 'ko'];
  api.data = { en: { title: 'Draft' }, ko: { title: 'Old' } };
  await run(0, 'pull');
  const manual = '{\n  "title": "Manual"\n}\n';
  write('locales/vi.json', manual);
  api.state.locales = ['en', 'ja', 'vi'];
  api.data = { en: api.data.en, ja: { title: 'Draft only' }, vi: { title: 'Manual' } };
  interruptBeforeRename(ws, 'vi.json');
  await run(86, 'pull', '--force');
  delete env.NODE_OPTIONS;
  assert.match(read('locales/ja.json'), /Draft only/);
  assert.equal(read('locales/vi.json'), manual);
  api.state.locales = ['en'];
  api.published = { en: { title: 'Live' } };
  const preview = JSON.parse(await run(0, 'pull', '--publish', '--dry-run', '--json'));
  assert.deepEqual(
    preview.changes
      .filter((c) => c.action === 'delete')
      .map((c) => c.file)
      .sort(),
    ['ja.json', 'ko.json'],
  );
  await run(0, 'pull', '--publish', '--force');
  assert.ok(!existsSync(file('locales/ja.json')));
  assert.ok(!existsSync(file('locales/ko.json')));
  assert.equal(read('locales/vi.json'), manual);
  assert.match(read('locales/en.json'), /Live/);
  assert.deepEqual(readdirSync(file('locales')).sort(), ['en.json', 'vi.json']);
});

test('published pull prunes retired downloads only in the workspace that created them', async (t) => {
  const { api, run, file, read, write } = await workspace(t);
  await run(0, 'pull');
  api.state.locales = ['en'];
  api.published = { en: { title: 'Live' } };
  mkdirSync(file('build'));
  write('build/ja.json', '{"other":"Manual"}');
  await run(0, 'pull', '--publish', '--output-dir', 'build');
  assert.match(read('build/ja.json'), /Manual/);

  const args = ['pull', '--publish'];
  const preview = JSON.parse(await run(0, ...args, '--dry-run', '--json'));
  assert.ok(preview.changes.some((c) => c.action === 'delete' && c.file === 'ja.json'));
  assert.match(read('locales/ja.json'), /こんにちは/);
  await run(0, ...args, '--force');
  assert.ok(!existsSync(file('locales/ja.json')));
  assert.match(read('locales/en.json'), /Live/);
  write('locales/ja.json', '{"other":"Manual"}');
  await run(0, ...args, '--force');
  assert.match(read('locales/ja.json'), /Manual/);
});

test('retiring a language protects local edits including locally deleted keys', async (t) => {
  const { api, run, file, read, write } = await workspace(t);
  await run(0, 'pull');
  api.state.locales = ['en'];
  delete api.data.ja;
  for (const value of ['{"title":"Unsynced"}', '{}']) {
    write('locales/ja.json', value);
    assert.match(await run(5, 'pull', '--json'), /Local edits in removed language/);
    assert.equal(read('locales/ja.json'), value);
  }
  await run(0, 'pull', '--force');
  assert.ok(!existsSync(file('locales/ja.json')));
});

test('a retired file in use by another alias blocks cleanup without losing its record', async (t) => {
  const { api, run, file, read } = await workspace(t);
  await run(0, 'pull');
  symlinkSync('ja.json', file('locales/backup.json'));
  api.state.locales = ['en'];
  delete api.data.ja;
  assert.match(await run(5, 'pull', '--force', '--json'), /Another link/);
  assert.match(read('locales/backup.json'), /こんにちは/);
  rmSync(file('locales/backup.json'));
  await run(0, 'pull');
  assert.ok(!existsSync(file('locales/ja.json')));
});

test('retired downloads are tracked per module, including linked and unassigned files', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  mkdirSync(file('locales/_store'));
  symlinkSync('_store', file('locales/auth'));
  api.data = {
    modules: { auth: api.data },
    unassigned: { en: { other: 'Other' }, ja: { other: 'その他' } },
    manifest: { modules: ['auth'] },
  };
  await run(0, 'pull');
  mkdirSync(file('locales/manual'));
  write('locales/manual/ja.json', '{"other":"Manual"}');
  write('locales/auth/ko.json', '{"other":"Unrelated"}');
  api.state.locales = ['en'];
  delete api.data.modules.auth.ja;
  delete api.data.unassigned.ja;
  await run(0, 'pull');
  assert.ok(!existsSync(file('locales/auth/ja.json')));
  assert.ok(!existsSync(file('locales/_unassigned/ja.json')));
  assert.match(read('locales/manual/ja.json'), /Manual/);
  assert.match(read('locales/auth/ko.json'), /Unrelated/);
});

test('public pulls prune unpublished translations in linked module directories', async (t) => {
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
  write('locales/auth/ja.json', '{"title":"Local edit"}');
  await run(5, ...args, '--json');
  assert.match(read('locales/auth/ja.json'), /Local edit/);
  write('locales/auth/ja.json', JSON.stringify(api.data.ja));
  await run(0, ...args, '--force');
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

test('a published pull protects source in a linked module', async (t) => {
  const { api, run, file, read, write } = await workspace(t, 'modular');
  mkdirSync(file('locales/storage'));
  symlinkSync('storage', file('locales/auth'));
  write('locales/storage/en.json', '{"title":"Local source"}');
  api.published = { modules: { auth: api.data }, manifest: { modules: ['auth'] } };
  const args = ['pull', '--publish'];
  await run(1, ...args);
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

test('a pull refuses a symlink to the source', async (t) => {
  const { run, read, file } = await workspace(t);
  await run(0, 'pull');
  const source = read('locales/en.json');
  const previous = read(index);
  rmSync(file('locales/ja.json'));
  symlinkSync('en.json', file('locales/ja.json'));
  await run(1, 'pull');
  assert.equal(read('locales/en.json'), source);
  assert.equal(read(index), previous);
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
  assert.equal(api.calls.length, 1);
  assert.ok(!existsSync(file('.x-locale/workspace.lock')));
});

test('published pulls need consent and protect drafts on the next push', async (t) => {
  const { api, run, read, write } = await workspace(t);
  await run(0, 'pull');
  api.published = structuredClone(api.data);
  write('locales/en.json', '{"title":"New draft"}');
  await run(0, 'push');
  assert.equal(JSON.parse(read('locales/en.json')).title, 'New draft');
  assert.equal(api.data.en.title, 'New draft');
  assert.match(await run(0, 'push'), /Nothing to push/);
  assert.match(await run(1, 'pull', '--publish'), /--force/);

  assert.equal(JSON.parse(read('locales/en.json')).title, 'New draft');
  await run(0, 'pull', '--publish', '--force');
  assert.equal(JSON.parse(read('locales/en.json')).title, 'Hello');
  assert.match(await run(1, 'push'), /--force/);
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

test('three-way conflict safety, convergence and remote-only changes', async (t) => {
  const { api, run, write } = await workspace(t);
  await run(0, 'pull');
  api.data.en.title = 'Remote';
  assert.match(await run(0, 'push'), /Nothing to push/);
  write('locales/en.json', '{"title":"Local"}');
  for (const flags of [[], ['--dry-run']]) {
    const report = JSON.parse(await run(5, 'push', '--json', ...flags));
    const [conflict] = report.conflicts;
    assert.equal(conflict.previous, 'Hello');
    assert.equal(conflict.local, 'Local');
    assert.equal(conflict.remote, 'Remote');
  }
  assert.equal(api.data.en.title, 'Remote');
  api.data.en.title = 'Local';
  assert.match(await run(0, 'push'), /Nothing to push/);
  api.data.en.title = 'New remote';
  assert.match(await run(0, 'push'), /Nothing to push/);
  assert.ok(!api.calls.some((c) => c.body && c.query.dry_run !== 'true'));
});

test('previews protect malformed files, never write state', async (t) => {
  const { run, api, file, read, write } = await workspace(t);
  await run(0, 'pull');
  const before = read(index);
  write('locales/en.json', '{"title":"Edited","new":"New"}');
  write('locales/ja.json', '{bad');
  const report = await run(0, 'pull', '--dry-run');
  assert.match(report, /ja.json/);
  assert.match(report, /malformed/i);
  assert.doesNotMatch(report, /Removed from local files/);
  assert.match(await run(0, 'pull', '--dry-run'), /en.json/);
  await run(1, 'pull');
  assert.equal(read(index), before);
  assert.equal(read('locales/ja.json'), '{bad');
  assert.ok(!existsSync(file(pending)));
  assert.ok(!api.calls.some((c) => c.body && c.query.dry_run !== 'true'));
});

test('first upload requires consent for uncertain text and incremental upload protects remote edits', async (t) => {
  const { run, api, write } = await workspace(t);
  write('locales/en.json', '{"title":"Local"}');
  assert.match(await run(5, 'push', '--detailed-exit-codes'), /--force/);
  assert.ok(!api.calls.some((c) => c.body));
  await run(0, 'push', '--force');
  api.data.en.title = 'Changed elsewhere';
  await run(0, 'push');
  assert.equal(api.data.en.title, 'Changed elsewhere');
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

test('a separate production export preserves history and hash-only diffs omit previous text', async (t) => {
  const { run, read, file, api } = await workspace(t);
  await run(0, 'pull');
  const before = read(index);
  api.published = { en: { title: 'Public' }, ja: {} };
  await run(0, 'pull', '--publish', '--output-dir', 'dist');
  assert.equal(read(index), before);
  assert.equal(JSON.parse(read('dist/en.json')).title, 'Public');
  assert.equal(read('.x-locale/history/.gitignore').trim(), '*');
  const { readdirSync } = await import('node:fs');
  for (const name of readdirSync(file('.x-locale/history')).filter((n) => n.endsWith('.json')))
    assert.equal(statSync(file('.x-locale/history/' + name)).mode & 0o777, 0o600);
  rmSync(file('.x-locale/history'), { recursive: true });
  api.data.en.title = 'Changed remotely';
  const change = JSON.parse(await run(0, 'pull', '--dry-run', '--json')).changes[0].changes[0];
  assert.equal(change.kind, 'pull');
  assert.ok(!('previous' in change));
  await run(0, 'pull');
  assert.equal(JSON.parse(read('locales/en.json')).title, 'Changed remotely');
});

test('interactive overwrite prompts default to no and accept explicit confirmation', async (t) => {
  const { read, write, file, env } = await workspace(t);
  write('locales/en.json', '{"title":"Edited"}');
  write(
    'tty.cjs',
    "for (const stream of [process.stdin,process.stdout]) Object.defineProperty(stream,'isTTY',{value:true});",
  );
  const { spawn } = await import('node:child_process');
  async function answer(reply) {
    const child = spawn(process.execPath, [bin, 'pull', '--publish'], {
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
    assert.match(out, /Continue/);
    assert.doesNotMatch(out, /\x1b\[3[0-9]m/);
    return exit;
  }
  assert.equal(await answer(''), 1);
  assert.match(read('locales/en.json'), /Edited/);
  assert.equal(await answer('y'), 0);
  assert.match(read('locales/en.json'), /Hello/);
});

test('a locally deleted key with a newer remote edit is a conflict even with hash-only history', async (t) => {
  const { api, run, file, write, read } = await workspace(t);
  await run(0, 'pull');
  rmSync(file('.x-locale/history'), { recursive: true });
  write('locales/en.json', '{}');
  api.data.en.title = 'Updated elsewhere';
  const diff = JSON.parse(await run(0, 'pull', '--dry-run', '--json'));
  assert.equal(diff.changes[0].changes[0].kind, 'conflict');

  await run(5, 'pull', '--json');
  assert.equal(read('locales/en.json'), '{}');
});

test('public-only keys are never silently recreated in the draft after a public pull', async (t) => {
  const { api, run } = await workspace(t);
  api.published = { en: { old_name: 'Live' }, ja: {} };
  await run(0, 'pull', '--publish');
  assert.match(await run(1, 'push'), /--force/);
  assert.ok(!api.calls.some((c) => c.body));
});

test('a published-only key needs review without history while new local keys stay pushable', async (t) => {
  const ws = await workspace(t);
  const { api, run, file, read, write } = ws;
  api.published = { en: { old_name: 'Live' }, ja: {} };
  await run(0, 'pull', '--publish');
  rmSync(file('.x-locale/history'), { recursive: true });
  write('locales/en.json', '{"old_name":"Live","fresh":"New"}');
  const blocked = JSON.parse(await run(5, 'push', '--json'));
  assert.deepEqual(
    blocked.conflicts.map((c) => c.key),
    ['old_name'],
  );
  assert.ok(!api.calls.some((c) => c.body));
  const out = await review(ws, 'r' + confirmPush);
  assert.match(out, /Update locally 0 · Remove locally 1/);
  assert.match(out, /Removed 1 local source string\(s\) missing from the draft\./);
  assert.deepEqual(
    api.calls.filter((c) => c.body).map((c) => c.body.strings),
    [{ fresh: 'New' }],
  );
  assert.deepEqual(JSON.parse(read('locales/en.json')), { fresh: 'New' });
  assert.match(await run(0, 'push'), /Nothing to push/);
});

test('interrupted public exports guard source even before history is saved', async (t) => {
  const ws = await workspace(t);
  const { api, run, env } = ws;
  api.published = { en: { old_name: 'Live' }, ja: {} };
  interruptBeforeRename(ws, 'ja.json');
  await run(86, 'pull', '--publish');
  delete env.NODE_OPTIONS;
  assert.match(await run(5, 'push', '--json'), /old_name/);
  assert.ok(!api.calls.some((c) => c.body));
});

test('published modular keys stay scoped to their module when history cannot be saved', async (t) => {
  const { api, run, write } = await workspace(t, 'modular');
  write('.x-locale/history', 'blocked');
  api.state.allow_duplicate_keys = true;
  api.published = {
    modules: { auth: { en: { title: 'Published' }, ja: {} }, home: { en: {}, ja: {} } },
    manifest: { modules: ['auth', 'home'] },
  };
  api.data = { modules: {}, manifest: { modules: [] } };
  assert.match(await run(0, 'pull', '--publish'), /Could not save private sync history/);
  write('locales/home/en.json', '{"title":"New"}');
  const blocked = JSON.parse(await run(5, 'push', '--json'));
  assert.deepEqual(
    blocked.conflicts.map((c) => c.key),
    ['auth/title'],
  );
  assert.ok(!api.calls.some((c) => c.body));
  await run(0, 'push', '--force');
  assert.equal(api.calls.at(-1).body.modules.auth.en.title, 'Published');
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
  write('locales/en.json', '{"created":"Updated"}');
  assert.equal(
    JSON.parse(await run(0, 'push', '--json')).review,
    'https://app.example.org/projects/demo/batches/batch',
  );
});

test('switching stages protects latest local edits on pull', async (t) => {
  const { run, api, write } = await workspace(t);
  api.published = { en: { title: 'Live' }, ja: { title: 'Published' } };
  await run(0, 'pull');
  await run(0, 'pull', '--publish', '--force');

  write('locales/ja.json', '{"title":"Local after public"}');
  await run(1, 'pull');
});

test('bare invocation shows usage instead of an internal Commander error', async () => {
  const result = await execute(process.execPath, [bin]).catch((error) => error);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /Usage: loc/);
  assert.doesNotMatch(result.stderr, /outputHelp/);
});

// Exercise the packaged entry point. Simulate a small terminal on pipes so
// key sequences and edits made during review are reproducible in CI.
async function review(ws, keys, expected = 0, duringReview = () => {}) {
  const { spawn } = await import('node:child_process');
  ws.write(
    'terminal.cjs',
    `
    for (const stream of [process.stdin, process.stdout])
      Object.defineProperty(stream, 'isTTY', { value: true });
    Object.assign(process.stdout, { rows: 16, columns: 70 });
    process.stdin.setRawMode = raw => { process.stdin.isRaw = raw; };
    process.on('exit', () => { if (process.stdin.isRaw) process.exitCode = 99; });
  `,
  );
  const child = spawn(process.execPath, [bin, 'push'], {
    cwd: ws.file('.'),
    env: { ...ws.env, NO_COLOR: '1', NODE_OPTIONS: '--require ./terminal.cjs' },
    timeout: 8000,
  });
  let out = '';
  let sent = false;
  child.stdout.on('data', (chunk) => {
    out += chunk;
    if (!sent && out.includes('Enter Review')) {
      sent = true;
      duringReview();
      child.stdin.write(keys);
    }
  });
  child.stderr.on('data', (chunk) => {
    out += chunk;
  });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, expected, out);
  assert.ok(out.includes('\x1b[?25h\x1b[?1049l'), out);
  return out;
}

const down = '\x1b[B';
const up = '\x1b[A';
const confirmPush = '\r\r';

test('multi-select keeps different groups, revises a decision and submits one batch', async (t) => {
  const ws = await workspace(t);
  const { api, run, read, write } = ws;
  api.data.en = { a: 'A', b: 'B', c: 'C', d: 'D', safe: 'before', untouched: 'old' };
  await run(0, 'pull');
  api.data.en = { a: 'RA', b: 'RB', c: 'RC', d: 'RD', safe: 'before', untouched: 'new' };
  const local = {
    a: 'LA',
    b: 'LB',
    c: 'LC',
    d: 'LD',
    safe: 'after',
    untouched: 'old',
    fresh: 'new',
  };
  write('locales/en.json', JSON.stringify(local));
  write('locales/ja.json', '{"extra":"untouched translation"}');
  // Keep a and c locally, take d and b from remote, then go back and change d.
  const out = await review(
    ws,
    '\r ' + down + down + ' LrR\r' + down + '\r' + down + down + 'l' + confirmPush,
  );
  assert.match(out, /Resolve every conflict/);
  assert.match(out, /2 selected/);
  assert.match(out, /4\/4 resolved/);
  assert.match(out, /Previous "A"/);
  assert.match(out, /Updated 1 local/);
  const uploads = api.calls.filter((c) => c.body);
  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0].body.strings, {
    a: 'LA',
    c: 'LC',
    d: 'LD',
    safe: 'after',
    fresh: 'new',
  });
  assert.deepEqual(JSON.parse(read('locales/en.json')), { ...local, b: 'RB' });
  assert.equal(api.data.en.untouched, 'new');
  assert.match(read('locales/ja.json'), /untouched translation/);
  assert.match(await run(0, 'push'), /Nothing to push/);
});

test('all remote choices apply without an import, even on first push and across modules', async (t) => {
  const ws = await workspace(t, 'modular');
  const { api, run, file, read, write } = ws;
  api.data = { modules: {}, manifest: { modules: ['auth', 'home'] } };
  for (const slug of ['auth', 'home']) {
    mkdirSync(file('locales/' + slug));
    write('locales/' + slug + '/en.json', '{"same/key":"local"}');
    api.data.modules[slug] = { en: { 'same/key': slug }, ja: {} };
  }
  const out = await review(ws, 'aaAR' + confirmPush);
  assert.match(out, /auth\/same\/key/);
  for (const slug of ['auth', 'home'])
    assert.deepEqual(JSON.parse(read('locales/' + slug + '/en.json')), { 'same/key': slug });
  assert.match(await run(0, 'push'), /Nothing to push/);
  assert.ok(!api.calls.some((c) => c.body));
});

test('large lists scroll, escape terminal controls, and cancel without writes', async (t) => {
  const ws = await workspace(t);
  const { api, write, read, file } = ws;
  const keys = Array.from({ length: 25 }, (_, i) => 'k' + String(i).padStart(2, '0'));
  api.data.en = Object.fromEntries(keys.map((k) => [k, 'server']));
  const original = JSON.stringify(
    Object.fromEntries(keys.map((k) => [k, '\x1b[31m' + '日本語'.repeat(120)])),
  );
  write('locales/en.json', original);
  for (const cancel of ['\x1b', '\x03', '\r\x1b\r', '\r' + up + '\r']) {
    const out = await review(ws, down.repeat(24) + '\x1b[6~al' + cancel, 1);
    assert.match(out, /Key +"k24"/);
    assert.match(out, /PgUp/);
    assert.ok(!out.includes('\x1b[31m'));
    assert.match(out, /cancelled/);
    assert.equal(read('locales/en.json'), original);
    assert.ok(!existsSync(file(index)));
    assert.ok(!existsSync(file(pending)));
  }
  assert.ok(!api.calls.some((c) => c.body));
});

test('source and draft are checked again before importing reviewed keys', async (t) => {
  const ws = await workspace(t);
  const { api, write, file } = ws;
  write('locales/en.json', '{"title":"Local","other":"New"}');
  const remote = await review(ws, 'l' + confirmPush, 1, () => {
    api.data.en.title = 'newer';
  });
  assert.match(remote, /Remote draft changed/);
  const local = await review(ws, 'r' + confirmPush, 1, () =>
    write('locales/en.json', '{"title":"edited"}'),
  );
  assert.match(local, /Local source changed/);
  assert.ok(!api.calls.some((c) => c.body));
  assert.ok(!existsSync(file(index)));
});

test('failed uploads and edits during upload cannot overwrite local strings', async (t) => {
  const ws = await workspace(t);
  const { api, file, write, read } = ws;
  const original = '{"title":"Local","safe":"New"}';
  write('locales/en.json', original);
  api.code = 409;
  await review(ws, 'r' + confirmPush, 1);
  assert.equal(read('locales/en.json'), original);
  assert.ok(!existsSync(file(index)));
  api.code = undefined;
  api.onImport = () => write('locales/en.json', '{"title":"Newer edit"}');
  const out = await review(ws, 'r' + confirmPush, 1);
  assert.match(out, /Upload succeeded.*Local resolution incomplete/);
  assert.match(read('locales/en.json'), /Newer edit/);
  assert.ok(existsSync(file(pending)));
  assert.equal(api.data.en.safe, 'New');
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

test('push rejects a source shared by two modules even when the regular path takes remote', async (t) => {
  const ws = await workspace(t, 'modular');
  const { api, run, file, read, write } = ws;
  api.state.allow_duplicate_keys = true;
  api.data = {
    modules: { auth: { en: { title: 'Auth draft' } }, home: { en: { title: 'Home draft' } } },
    manifest: { modules: ['auth', 'home'] },
  };
  mkdirSync(file('locales/home'));
  mkdirSync(file('locales/auth'));
  for (const slug of ['auth', 'home']) write('locales/' + slug + '/en.json', '{"title":"Local"}');
  const out = await review(ws, 'lr' + confirmPush, 1, () => {
    rmSync(file('locales/auth'), { recursive: true });
    symlinkSync('home', file('locales/auth'));
  });
  assert.match(out, /distinct source files/);
  assert.match(await run(5, 'push', '--force', '--json'), /distinct source files/);
  assert.equal(read('locales/home/en.json'), '{"title":"Local"}');
  assert.ok(!api.calls.some((c) => c.body));
  assert.ok(!existsSync(file(index)));
  assert.ok(!existsSync(file(pending)));
});

test('remote choices reject reverse target aliases before upload and recheck after import', async (t) => {
  const ws = await workspace(t);
  const { api, file, read, write } = ws;
  const original = '{"title":"Local","other":"New"}';
  write('locales/en.json', original);
  const link = () => symlinkSync('en.json', file('locales/ja.json'));
  link();
  assert.match(await review(ws, 'r' + confirmPush, 1), /Another locale shares/);
  assert.ok(!api.calls.some((c) => c.body));
  assert.ok(!existsSync(file(pending)));
  rmSync(file('locales/ja.json'));
  api.onImport = link;
  assert.match(await review(ws, 'r' + confirmPush, 1), /Upload succeeded.*Another locale shares/);
  assert.equal(read('locales/ja.json'), original);
  assert.equal(read('locales/en.json'), original);
  assert.ok(existsSync(file(pending)));
});

test('a target in a different module cannot alias a source chosen for replacement', async (t) => {
  const ws = await workspace(t, 'modular');
  const { api, file, write, read } = ws;
  api.data = { modules: { auth: api.data }, manifest: { modules: ['auth'] } };
  mkdirSync(file('locales/auth'));
  mkdirSync(file('locales/home'));
  write('locales/auth/en.json', '{"title":"Local"}');
  symlinkSync('../auth/en.json', file('locales/home/ja.json'));
  assert.match(await review(ws, 'r' + confirmPush, 1), /Another locale shares/);
  assert.match(read('locales/auth/en.json'), /Local/);
  assert.ok(!api.calls.some((c) => c.body));
});

test('keeping remote refuses a linked source before uploading unrelated keys', async (t) => {
  const ws = await workspace(t);
  const { file, write, read, api } = ws;
  const original = '{"title":"Local","other":"New"}';
  write('outside.json', original);
  symlinkSync('../outside.json', file('locales/en.json'));
  const output = await review(ws, 'r' + confirmPush, 1);
  assert.match(output, /linked source path/);
  assert.equal(read('outside.json'), original);
  assert.ok(!api.calls.some((call) => call.body));
});

test('review screen separates local updates and local removals when resolving a batch', async (t) => {
  const ws = await workspace(t);
  const { api, run, read, write } = ws;
  api.data.en = { banner: 'Old banner', old_title: 'Old title' };
  await run(0, 'pull');
  // Teammate updates banner and renames old_title to hero_title.
  api.data.en = { banner: 'Remote banner', hero_title: 'Old title' };
  write('locales/en.json', JSON.stringify({ banner: 'Local banner', old_title: 'Local title' }));
  const out = await review(ws, 'ar' + confirmPush);
  assert.match(out, /Update locally 1 · Remove locally 1/);
  assert.match(out, /Updated 1 and removed 1 local source string\(s\) from the draft\./);
  assert.deepEqual(JSON.parse(read('locales/en.json')), { banner: 'Remote banner' });
  assert.match(await run(0, 'push'), /Nothing to push/);
  // Private sync history should also forget old_title so a published pull preview treats it as a clean pull.
  api.published = { en: { banner: 'Remote banner', old_title: 'Published old' }, ja: {} };
  const preview = JSON.parse(await run(0, 'pull', '--publish', '--dry-run', '--json'));
  const sourcePreview = preview.changes.find((c) => c.file === 'en.json');
  assert.equal(sourcePreview.changes.find((c) => c.key === 'old_title')?.kind, 'pull');
  assert.ok(!sourcePreview.risks.some((risk) => risk.includes('old_title')));
});

test('pull recovery succeeds when a leftover temp file disappears before apply', async (t) => {
  const ws = await workspace(t);
  const { api, run, file, read, write, env } = ws;
  const { readdirSync } = await import('node:fs');
  api.state.locales = ['en', 'ja'];
  api.data = { en: { title: 'Draft' }, ja: { title: '下書き' } };
  interruptBeforeRename(ws, 'ja.json');
  await run(86, 'pull', '--force');
  const leftover = readdirSync(file('locales')).find((name) => name.endsWith('.tmp'));
  assert.ok(leftover);
  write(
    'drop-leftover.cjs',
    `
    const fs = require('node:fs');
    const path = require('node:path');
    const open = fs.openSync;
    fs.openSync = (target, ...rest) => {
      if (path.basename(String(target)) === 'push-index.pending') {
        fs.rmSync(${JSON.stringify(file('locales/' + leftover))}, { force: true });
      }
      return open(target, ...rest);
    };
  `,
  );
  env.NODE_OPTIONS = '--require ./drop-leftover.cjs';
  await run(0, 'pull', '--force');
  delete env.NODE_OPTIONS;
  assert.ok(!existsSync(file(pending)));
  assert.equal(JSON.parse(read('locales/en.json')).title, 'Draft');
  assert.equal(JSON.parse(read('locales/ja.json')).title, '下書き');
  assert.deepEqual(readdirSync(file('locales')).sort(), ['en.json', 'ja.json']);
  // Subsequent draft pulls after remote edits should succeed without --force.
  api.data.en = { title: 'Draft v2' };
  await run(0, 'pull');
  assert.equal(JSON.parse(read('locales/en.json')).title, 'Draft v2');
});

test('non-interactive conflict and pull preview output escape terminal control and bidi characters', async (t) => {
  const { api, run, write } = await workspace(t);
  const key = 'bad\x1b[31m\u202ekey';
  api.data.en = { [key]: 'Initial' };
  await run(0, 'pull');
  api.data.en = { [key]: '\x9b31mRemote\u202eText' };
  write('locales/en.json', JSON.stringify({ [key]: 'Local' }));
  const pushOut = await run(1, 'push', '--dry-run');
  assert.match(pushOut, /\\u009b31mRemote\\u202eText/);
  assert.ok(!pushOut.includes('\x1b'));
  assert.ok(!pushOut.includes('\x9b'));
  assert.ok(!pushOut.includes('\u202e'));
  const pullOut = await run(0, 'pull', '--dry-run');
  assert.match(pullOut, /bad\\u001b\[31m\\u202ekey/);
  assert.match(pullOut, /\\u009b31mRemote\\u202eText/);
  assert.ok(!pullOut.includes('\x1b'));
  assert.ok(!pullOut.includes('\x9b'));
  assert.ok(!pullOut.includes('\u202e'));
});

test('published pull recovery clears stale draft index and pending marker without touching separate builds', async (t) => {
  const ws = await workspace(t);
  const { api, run, file, env } = ws;
  api.published = { en: { title: 'Live' }, ja: { title: '公開' } };
  await run(0, 'pull');
  assert.ok(existsSync(file(index)));
  interruptBeforeRename(ws, 'ja.json');
  await run(86, 'pull', '--publish', '--force');
  delete env.NODE_OPTIONS;
  assert.ok(existsSync(file(index)));
  assert.ok(existsSync(file(pending)));
  // A separate output directory must leave the working index and pending marker intact.
  await run(0, 'pull', '--publish', '--output-dir', 'build');
  assert.ok(existsSync(file(index)));
  assert.ok(existsSync(file(pending)));
  // Recovering the same workspace clears both files and warns about the published source.
  const recovered = await run(0, 'pull', '--publish', '--force');
  assert.match(recovered, /Public source downloaded/);
  assert.ok(!existsSync(file(index)));
  assert.ok(!existsSync(file(pending)));
});

test('invalid or tampered pull inventory fails safely without deleting files', async (t) => {
  const { run, file, read, write } = await workspace(t);
  const { readdirSync } = await import('node:fs');
  await run(0, 'pull');
  const invName = readdirSync(file('.x-locale')).find((n) => n.startsWith('pull-files-'));
  assert.ok(invName);
  const inv = '.x-locale/' + invName;
  write('keep.json', '{"safe":"yes"}');
  const keepStat = statSync(file('keep.json'), { bigint: true });
  const keepId = keepStat.dev + ':' + keepStat.ino;

  // Malformed JSON
  write(inv, '{bad');
  assert.match(await run(5, 'pull', '--json'), /Invalid pull inventory/);
  // Path-traversal pending.temp must be rejected before any cleanup
  write(
    inv,
    JSON.stringify([
      {
        slug: '',
        locale: 'ja',
        target: 'ja.json',
        hash: '0'.repeat(64),
        pending: { id: keepId, temp: '../keep.json' },
      },
    ]),
  );
  assert.match(await run(5, 'pull', '--json'), /Invalid pull inventory/);
  assert.equal(read('keep.json'), '{"safe":"yes"}');
  // Symlinked inventory file
  rmSync(file(inv));
  symlinkSync('../keep.json', file(inv));
  assert.match(await run(5, 'pull', '--json'), /Invalid pull inventory/);
  assert.equal(read('keep.json'), '{"safe":"yes"}');
});

test('retiring a language clears its sync history so re-adding it pulls cleanly', async (t) => {
  const { api, run, read, write } = await workspace(t);
  await run(0, 'pull');
  api.state.locales = ['en'];
  delete api.data.ja;
  await run(0, 'pull');
  // Re-add ja with updated text: dry-run must report a clean pull, not a conflict.
  api.state.locales = ['en', 'ja'];
  api.data.ja = { title: '新しい' };
  const preview = JSON.parse(await run(0, 'pull', '--dry-run', '--json'));
  const ja = preview.changes.find((c) => c.file === 'ja.json');
  assert.equal(ja.action, 'create');
  assert.deepEqual(ja.risks, []);
  assert.equal(ja.changes[0].kind, 'pull');
  // Even with an empty local file, pulling the re-added language succeeds without --force.
  write('locales/ja.json', '{}');
  await run(0, 'pull');
  assert.equal(JSON.parse(read('locales/ja.json')).title, '新しい');
});

test('retiring a language refuses to delete a file replaced by a symlink', async (t) => {
  const { api, run, file, read, write } = await workspace(t);
  await run(0, 'pull');
  write('keep.json', '{"safe":"yes"}');
  rmSync(file('locales/ja.json'));
  symlinkSync('../keep.json', file('locales/ja.json'));
  api.state.locales = ['en'];
  delete api.data.ja;
  assert.match(await run(5, 'pull', '--force', '--json'), /Check linked file/);
  assert.equal(read('keep.json'), '{"safe":"yes"}');
});
