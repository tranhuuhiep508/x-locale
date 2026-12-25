import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:https';
import { createServer as createProxy } from 'node:http';
import { connect } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('TLS 1.3 requires a trusted certificate and honors the corporate CA file', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'loc-tls-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cert = join(cwd, 'cert.pem');
  const key = join(cwd, 'key.pem');
  writeFileSync(
    join(cwd, 'openssl.cnf'),
    '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\n',
  );
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      'openssl.cnf',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { cwd, stdio: 'ignore' },
  );
  const server = createServer(
    { cert: readFileSync(cert), key: readFileSync(key), minVersion: 'TLSv1.3' },
    (req, res) => {
      assert.equal(req.headers['x-api-key'], 'tls-key');
      assert.equal(req.socket.getProtocol(), 'TLSv1.3');
      res.end('{"slug":"demo","base_language":"en"}');
    },
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const env = { X_LOCALE_API_KEY: 'tls-key', NO_PROXY: '*' };
  const bin = process.env.LOC_TEST_BIN || fileURLToPath(new URL('../dist/loc.js', import.meta.url));
  const args = [bin, 'init', '-y', '-u', 'https://127.0.0.1:' + server.address().port];
  const run = () => promisify(execFile)(process.execPath, args, { cwd, env, timeout: 10000 });
  await t.test('rejects an untrusted certificate', async () => {
    await assert.rejects(run(), (error) => error.code === 1 && /certificate/i.test(error.stderr));
  });

  let tunnels = 0;
  const proxy = createProxy();
  proxy.on('connect', (req, client, head) => {
    assert.equal(req.url, '127.0.0.1:' + server.address().port);
    assert.equal(req.headers['x-api-key'], undefined);
    tunnels++;
    const upstream = connect(server.address().port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  env.SSL_CERT_FILE = cert;
  const address = '127.0.0.1:' + proxy.address().port;
  await t.test('NO_PROXY bypasses the proxy with a trusted CA', async () => {
    env.HTTPS_PROXY = 'http://' + address;
    assert.match((await run()).stdout, /Initialized/);
    assert.equal(tunnels, 0);
  });

  delete env.NO_PROXY;
  for (const [format, proxyUrl] of [
    ['URL', 'http://' + address],
    ['host and port', address],
  ]) {
    await t.test('tunnels TLS through HTTPS_PROXY specified as ' + format, async () => {
      env.HTTPS_PROXY = proxyUrl;
      const before = tunnels;
      assert.match((await run()).stdout, /Initialized/);
      assert.equal(tunnels, before + 1);
    });
  }

  await t.test('rejects an untrusted certificate through HTTPS_PROXY', async () => {
    delete env.SSL_CERT_FILE;
    env.HTTPS_PROXY = 'http://' + address;
    const before = tunnels;
    await assert.rejects(run(), (error) => error.code === 1 && /certificate/i.test(error.stderr));
    assert.equal(tunnels, before + 1);
  });
});
