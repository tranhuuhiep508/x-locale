import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';

if (process.platform === 'darwin' && process.versions.node.startsWith('24.') && process.env.LOC_TEST_BIN) {
  test('Compare packaged TLS fixtures with fresh Node processes', async () => {
    const counts = {};
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    for (let i = 0; i < 60; i++) {
      await Promise.all(['tls-original.mjs', 'test/tls.test.js'].map(async file => {
        try {
          await promisify(execFile)(process.execPath, ['--test', resolve(file)], { env, timeout: 20000 });
        } catch (error) {
          console.error('trial failure', i, file, error.stdout.slice(-1800));
          counts[file] = (counts[file] || 0) + 1;
        }
      }));
    }
    console.log('comparison failures', counts);
    if (Object.keys(counts).length) throw new Error('TLS failure observed');
  });
}
