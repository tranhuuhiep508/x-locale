import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';

function agentFor(url, ca) {
  const env = (name) => process.env[name.toLowerCase()] || process.env[name];
  const secure = url.protocol === 'https:';
  const proxy = env(secure ? 'HTTPS_PROXY' : 'HTTP_PROXY') || env('ALL_PROXY');
  if (!proxy) return;
  const port = url.port || (secure ? '443' : '80');
  const bypass = (env('NO_PROXY') || '').toLowerCase().split(/[,\s]+/);
  for (const entry of bypass) {
    if (entry === '*') return;
    const host = entry.replace(/:\d+$/, '').replace(/^\*?\./, '');
    if (/:\d+$/.test(entry) && !entry.endsWith(':' + port)) continue;
    if (host && (url.hostname === host || url.hostname.endsWith('.' + host))) return;
  }
  const Agent = secure ? HttpsProxyAgent : HttpProxyAgent;
  return new Agent(proxy, { ca });
}

function detail(value, fallback) {
  if (typeof value === 'string') return value;
  if (typeof value?.message === 'string') {
    const lines = [value.message];
    if (Array.isArray(value.pending_remove) && value.pending_remove.length)
      lines.push('Pending remove: ' + value.pending_remove.join(', '));
    if (Array.isArray(value.tombstones) && value.tombstones.length)
      lines.push('Tombstones: ' + value.tombstones.join(', '));
    return lines.join('\n');
  }
  if (Array.isArray(value))
    return value
      .map((v) => (Array.isArray(v?.loc) ? v.loc.join('.') + ': ' + v.msg : String(v)))
      .join('; ');
  return fallback;
}

export async function request(config, path, action, query = {}, payload) {
  const url = new URL(config.api_url + '/api/' + path);
  url.search = new URLSearchParams(query);
  const ca = process.env.SSL_CERT_FILE ? readFileSync(process.env.SSL_CERT_FILE) : undefined;
  const transport = url.protocol === 'https:' ? https : http;
  const headers = { 'X-API-Key': config.api_key, Prefer: 'respond-async' };
  const body = JSON.stringify(payload);
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  let status, text;
  try {
    const response = await new Promise((resolve, reject) => {
      const req = transport.request(
        url,
        {
          method: body ? 'POST' : 'GET',
          headers,
          ca,
          agent: agentFor(url, ca),
          signal: AbortSignal.timeout(120000),
        },
        resolve,
      );
      req.on('error', reject);
      req.end(body);
    });
    status = response.statusCode;
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch (error) {
    throw new Error(action + ' failed: cannot reach server (' + error.message + ')');
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    /* Non-JSON error pages still carry an HTTP status. */
  }
  if (status < 200 || status >= 300) {
    const message = detail(data?.detail, text.trim() || 'HTTP ' + status);
    throw Object.assign(new Error(action + ' failed (' + status + '): ' + message), { status });
  }
  if (data === undefined) throw new Error(action + ' failed: server returned invalid JSON');
  return data;
}

export function projectRequest(config, route, ...args) {
  return request(config, 'projects/' + encodeURIComponent(config.project) + '/' + route, ...args);
}

export async function waitForJob(config, id) {
  const limit = Number(process.env.X_LOCALE_JOB_TIMEOUT?.trim() || 1800);
  if (!Number.isFinite(limit)) throw new Error('X_LOCALE_JOB_TIMEOUT must be a number of seconds');
  const deadline = performance.now() + limit * 1000;
  let delay = 1000;
  for (;;) {
    let job;
    try {
      job = await request(config, 'jobs/' + encodeURIComponent(id), 'Push status');
    } catch (error) {
      // Poll errors do not establish whether the import committed.
      throw new Error(error.message + ' (job ' + id + '). The job may still finish on the server.');
    }
    if (job?.status === 'completed') return job.result;
    if (job?.status === 'failed') {
      const error = job.result?.error;
      const status = error?.status_code;
      const message = detail(error?.detail, job.error || 'job failed');
      throw Object.assign(
        new Error('Push failed (' + (status ?? 'job') + '): ' + message + ' (job ' + id + ')'),
        { status },
      );
    }
    const p = job?.progress;
    const counts = p?.chunks_total ? ' ' + (p.chunks_done || 0) + '/' + p.chunks_total : '';
    if (process.stderr.isTTY)
      console.error('Server is importing (job ' + id + '): ' + (p?.phase || 'running') + counts);
    if (performance.now() >= deadline) {
      throw new Error(
        'Push is still running on the server after ' +
          limit +
          's (job ' +
          id +
          '). Set X_LOCALE_JOB_TIMEOUT to wait longer.',
      );
    }
    await sleep(delay);
    delay = Math.min(3000, delay * 1.5);
  }
}
