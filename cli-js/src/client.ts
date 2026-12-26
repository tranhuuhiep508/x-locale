import { isObject, message, type Config, type ImportPayload } from './types.js';
import { CliError, type progress } from './output.js';
import { cliVersion } from './workspace.js';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { isIPv6 } from 'node:net';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';

class TunnelProxyAgent extends HttpsProxyAgent<string> {
  private readonly abortSignal?: AbortSignal;

  constructor(proxy: URL, opts: { ca?: Buffer; signal?: AbortSignal }) {
    super(proxy, opts);
    this.abortSignal = opts.signal;
  }

  // Work around nodejs/node#68144 (Node 22.24 / 24.24 / 26.15):
  // http.ClientRequest checks Agent.hasPendingRead(socket) even on fresh
  // non-pooled TLS sockets over a CONNECT tunnel, mistaking unread ServerHello
  // or TLS 1.3 NewSessionTicket bytes for stale keep-alive data and failing
  // with "socket hang up".
  override async connect(
    req: http.ClientRequest,
    opts: Parameters<HttpsProxyAgent<string>['connect']>[1],
  ) {
    const socket = await super.connect(req, opts);
    if (socket instanceof tls.TLSSocket) {
      await new Promise<void>((resolve, reject) => {
        const signal = this.abortSignal;
        const done = (error?: Error) => {
          socket.off('secureConnect', onConnect);
          socket.off('error', onError);
          socket.off('close', onClose);
          signal?.removeEventListener('abort', onAbort);
          if (error) {
            socket.destroy();
            reject(error);
          } else {
            resolve();
          }
        };
        const onConnect = () => done();
        const onError = (error: Error) => done(error);
        const onClose = () => done(new Error('TLS connection closed before handshake completed'));
        const onAbort = () =>
          done(
            signal?.reason instanceof Error
              ? signal.reason
              : new Error('Request aborted during TLS handshake'),
          );
        if (signal?.aborted) {
          onAbort();
          return;
        }
        socket.once('secureConnect', onConnect);
        socket.once('error', onError);
        socket.once('close', onClose);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      // Safe because agentFor creates a single-use, non-pooled agent per request.
      const handle = (socket as unknown as { _handle?: { hasPendingRead?: unknown } })._handle;
      if (handle && typeof handle.hasPendingRead === 'function') {
        Object.defineProperty(handle, 'hasPendingRead', {
          value: undefined,
          configurable: true,
          writable: true,
        });
        req.once('socket', () => {
          delete handle.hasPendingRead;
        });
      }
    }
    return socket;
  }
}

function proxyUrl(input: string) {
  const value = input.trim();
  try {
    const url = new URL(value.includes('://') ? value : 'http://' + value);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.port === '0')
      throw new Error();
    return url;
  } catch {
    // Proxy URLs may include credentials.
    throw new Error('Invalid proxy URL. Expected an HTTP or HTTPS proxy with a host.');
  }
}

function agentFor(url: URL, signal: AbortSignal, ca?: Buffer) {
  const env = (name: string) => process.env[name.toLowerCase()] || process.env[name];
  const secure = url.protocol === 'https:';
  const proxy = env(secure ? 'HTTPS_PROXY' : 'HTTP_PROXY') || env('ALL_PROXY');
  if (!proxy) return;
  const port = url.port || (secure ? '443' : '80');
  const bypass = (env('NO_PROXY') || '').toLowerCase().split(/[,\s]+/);
  for (const entry of bypass) {
    if (entry === '*') return;
    // Bare IPv6 literals have no port. Only [address]:port scopes one to a port.
    const match = isIPv6(entry) ? null : /:(\d+)$/.exec(entry);
    if (match && match[1] !== port) continue;
    const host = entry.slice(0, match?.index).replace(/^\*?\./, '');
    const address = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    if (isIPv6(address) && !address.includes('%')) {
      if (new URL('http://[' + address + ']').hostname === url.hostname) return;
      continue;
    }
    if (host && (url.hostname === host || url.hostname.endsWith('.' + host))) return;
  }
  const Agent = secure ? TunnelProxyAgent : HttpProxyAgent;
  // CONNECT happens on the agent's own socket before ClientRequest owns it.
  return new Agent(proxyUrl(proxy), { ca, signal });
}

function detail(value: unknown, fallback: string) {
  if (typeof value === 'string') return value;
  if (isObject(value) && typeof value.message === 'string') {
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

type Credentials = Pick<Config, 'api_url' | 'api_key'>;
type Query = Record<string, string | boolean>;

export async function request(
  config: Credentials,
  path: string,
  action: string,
  query: Query = {},
  payload?: ImportPayload,
): Promise<unknown> {
  const url = new URL(config.api_url + '/api/' + path);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  const ca = process.env.SSL_CERT_FILE ? readFileSync(process.env.SSL_CERT_FILE) : undefined;
  const transport = url.protocol === 'https:' ? https : http;
  const headers: http.OutgoingHttpHeaders = {
    'X-API-Key': config.api_key,
    'X-CLI-Version': cliVersion,
    'User-Agent': 'x-locale-cli/' + cliVersion,
    Prefer: 'respond-async',
  };
  const body = JSON.stringify(payload);
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  let status, text;
  try {
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const signal = AbortSignal.timeout(120000);
      const req = transport.request(
        url,
        {
          method: body ? 'POST' : 'GET',
          headers,
          ca,
          agent: agentFor(url, signal, ca),
          signal,
        },
        resolve,
      );
      req.on('error', reject);
      req.end(body);
    });
    status = response.statusCode ?? 0;
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(chunk);
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch (error) {
    throw new CliError(4, action + ' failed: cannot reach server (' + message(error) + ')');
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    /* Non-JSON error pages still carry an HTTP status. */
  }
  if (status < 200 || status >= 300) {
    const message = detail(isObject(data) ? data.detail : undefined, text.trim() || 'HTTP ' + status);
    throw Object.assign(new Error(action + ' failed (' + status + '): ' + message), { status });
  }
  if (data === undefined) throw new CliError(4, action + ' failed: server returned invalid JSON');
  return data;
}

export function projectRequest(
  config: Config,
  route: string,
  action: string,
  query: Query,
  payload?: ImportPayload,
) {
  return request(
    config,
    'projects/' + encodeURIComponent(config.project) + '/' + route,
    action,
    query,
    payload,
  );
}

export async function waitForJob(
  config: Config,
  id: string,
  indicator: ReturnType<typeof progress>,
): Promise<unknown> {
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
      throw new CliError(
        4,
        message(error) + ' (job ' + id + '). The job may still finish on the server.',
      );
    }
    if (!isObject(job))
      throw new CliError(4, 'Push status failed: invalid job response (job ' + id + ').');
    if (job.status === 'completed') return job.result;
    if (job.status === 'failed') {
      const error = isObject(job.result) && isObject(job.result.error) ? job.result.error : {};
      const status = error.status_code;
      const message = detail(error.detail, typeof job.error === 'string' ? job.error : 'job failed');
      throw Object.assign(
        new CliError(
          status === 409 ? 5 : status === 401 || status === 403 ? 3 : 4,
          'Push failed (' + (status ?? 'job') + '): ' + message + ' (job ' + id + ')',
        ),
        { status },
      );
    }
    const p = isObject(job.progress) ? job.progress : {};
    const counts =
      typeof p.chunks_total === 'number' &&
      p.chunks_total > 0 &&
      typeof p.chunks_done === 'number' &&
      p.chunks_done >= 0 &&
      p.chunks_done <= p.chunks_total
        ? ' ' + Math.floor((100 * p.chunks_done) / p.chunks_total) + '%'
        : '';
    indicator.update('Importing ' + (p.phase || 'changes') + counts);
    if (performance.now() >= deadline) {
      throw new CliError(
        4,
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
