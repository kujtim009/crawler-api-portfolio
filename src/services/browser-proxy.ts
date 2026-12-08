import { proxySessionEnded, PROXY_SESSION_ENDED } from './proxy-rejection';
import http from 'http';
import https from 'https';
import { Socket, connect as connectSocket, isIPv6 } from 'net';
import { validateUrl } from './url-validator';
import { logger } from '../utils/logger';
import { blockedBrowserBackgroundHost } from './browser-background';

/** Keep upstream service credentials out of browser-wide HTTP authentication.
 * Each request owns a loopback-only bridge; the browser receives no credentials.
 */
export async function withBrowserProxy<T>(proxyUrl: string | undefined, run: (browserProxy: string | undefined) => Promise<T>, scope: { signal?: AbortSignal; deadlineAt?: number; guardTargets?: boolean } = {}): Promise<T> {
  if (!proxyUrl && !scope.guardTargets) return run(undefined);
  const upstream = proxyUrl ? new URL(proxyUrl) : undefined;
  if (upstream && !['http:', 'https:'].includes(upstream.protocol)) throw new Error('Proxy URL must use HTTP or HTTPS.');
  const authorization = upstream?.username
    ? { 'proxy-authorization': 'Basic ' + Buffer.from(decodeURIComponent(upstream.username) + ':' + decodeURIComponent(upstream.password)).toString('base64') }
    : {};
  const pinnedTarget = async (target: URL) => {
    if (!scope.guardTargets) return target;
    const validated = await validateUrl(target.href);
    const pinned = new URL(target.href);
    pinned.hostname = isIPv6(validated.pinnedIp) ? '[' + validated.pinnedIp + ']' : validated.pinnedIp;
    return pinned;
  };
  let blockedConnections = 0;
  const transport = upstream?.protocol === 'https:' ? https : http;
  const sockets = new Set<Socket>();
  const requests = new Set<http.ClientRequest>();
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  let closing = false;
  const retriesByAuthority = new Map<string, number>();
  let retriesRemaining = 4;
  const deadlineAt = scope.deadlineAt ?? Date.now() + 60000;
  const cancelPending = () => {
    closing = true;
    for (const timer of retryTimers) clearTimeout(timer);
    retryTimers.clear();
    for (const req of requests) req.destroy();
    for (const socket of sockets) socket.destroy();
  };
  let accessDenied: string | undefined;
  let endedSession = false;
  const track = (socket: Socket) => { socket.on('error', () => socket.destroy()); sockets.add(socket); socket.once('close', () => sockets.delete(socket)); };
  const makeRequest = (options: http.RequestOptions) => {
    const req = transport.request({ ...(upstream ? { hostname: upstream.hostname, port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80) } : {}), ...options,
      // Host belongs to the CONNECT destination; TLS authenticates the proxy.
      ...(upstream?.protocol === 'https:' ? { servername: upstream.hostname } : {}), timeout: Math.max(1, Math.min(30000, deadlineAt - Date.now())) });
    requests.add(req); req.once('close', () => requests.delete(req));
    req.once('timeout', () => req.destroy(Object.assign(new Error('Upstream proxy connection timeout'), { code: 'ETIMEDOUT' })));
    return req;
  };
  const server = http.createServer(async (incoming, outgoing) => {
    let target: URL;
    try { target = new URL(incoming.url || ''); if (target.protocol !== 'http:') throw new Error(); }
    catch { outgoing.writeHead(400).end(); return; }
    if (blockedBrowserBackgroundHost(target.hostname)) {
      blockedConnections++;
      outgoing.writeHead(403).end('Browser background service disabled');
      return;
    }
    let pinned: URL;
    try { pinned = await pinnedTarget(target); } catch { outgoing.writeHead(403).end('Destination blocked'); return; }
    if (closing || outgoing.destroyed || scope.signal?.aborted) { outgoing.destroy(); return; }
    const headers: http.OutgoingHttpHeaders = { ...incoming.headers, host: target.host };
    delete headers['proxy-authorization'];
    Object.assign(headers, authorization);
    const req = makeRequest({ method: incoming.method, headers,
      ...(upstream ? { path: pinned.href } : { hostname: pinned.hostname.replace(/^\[|\]$/g, ''), port: pinned.port || 80,
        path: pinned.pathname + pinned.search }) });
    req.on('response', res => {
      if (res.statusCode === 407) {
        accessDenied = 'Proxy CONNECT failed: 407';
        logger.warn('Browser proxy request rejected', { hostname: target.hostname, status: 407, method: 'HTTP' });
      }
      const responseHeaders = { ...res.headers }; delete responseHeaders['proxy-authenticate'];
      outgoing.writeHead(res.statusCode || 502, responseHeaders); res.pipe(outgoing);
    });
    req.on('error', () => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(); });
    incoming.on('aborted', () => req.destroy()); incoming.pipe(req);
  });
  server.on('connection', track);
  server.on('connect', async (incoming, client, head) => {
    let target: URL;
    try { target = new URL('https://' + incoming.url); if (target.username || target.password || target.pathname !== '/') throw new Error(); }
    catch { client.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    if (blockedBrowserBackgroundHost(target.hostname)) {
      blockedConnections++;
      client.end('HTTP/1.1 403 Browser background service disabled\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    let pinned: URL;
    try { pinned = await pinnedTarget(target); } catch { client.end('HTTP/1.1 403 Destination blocked\r\n\r\n'); return; }
    if (closing || client.destroyed || scope.signal?.aborted) { client.destroy(); return; }
    if (!upstream) {
      const direct = connectSocket({ host: pinned.hostname.replace(/^\[|\]$/g, ''), port: Number(pinned.port) || 443 });
      track(direct);
      direct.setTimeout(Math.max(1, deadlineAt - Date.now()), () => direct.destroy());
      direct.on('error', () => client.destroy());
      direct.once('close', () => client.destroy());
      client.once('close', () => direct.destroy());
      direct.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) direct.write(head);
        direct.pipe(client); client.pipe(direct);
      });
      return;
    }
    const authority = pinned.hostname + ':' + (pinned.port || '443');
    const scheduleRetry = (status?: number, code?: string) => {
      const used = retriesByAuthority.get(authority) ?? 0;
      const delayMs = (used + 1) * 1000;
      if (closing || client.destroyed || client.writableEnded || scope.signal?.aborted
        || used >= 2 || retriesRemaining <= 0 || deadlineAt - Date.now() <= delayMs) return false;
      retriesByAuthority.set(authority, used + 1); retriesRemaining--;
      logger.warn('Retrying unopened browser proxy tunnel', { status, code, retry: used + 1, delayMs });
      const timer = setTimeout(() => { retryTimers.delete(timer); connect(); }, delayMs);
      retryTimers.add(timer);
      return true;
    };
    const connect = () => {
      if (closing || client.destroyed || client.writableEnded) return;
      if (scope.signal?.aborted || Date.now() >= deadlineAt) { client.destroy(); return; }
      let opened = false;
      const req = makeRequest({ method: 'CONNECT', path: authority, headers: { Host: authority, ...authorization } });
      const cancel = () => req.destroy();
      client.once('close', cancel);
      req.once('close', () => client.removeListener('close', cancel));
      req.on('connect', (response, socket, upstreamHead) => {
        track(socket);
        if (response.statusCode !== 200) {
          socket.destroy();
          logger.warn('Browser proxy tunnel rejected', { hostname: target.hostname, status: response.statusCode });
          const terminal = proxySessionEnded(response.statusCode, response.headers['x-error-message']);
          if (terminal) endedSession = true;
          // Only unopened tunnels are retried. Keep the same sticky identity;
          // never replay navigation/actions or override a cooldown/session expiry.
          if (!terminal && [502, 503, 504, 522].includes(response.statusCode || 0)
            && response.headers['retry-after'] === undefined && scheduleRetry(response.statusCode)) return;
          if ([400,403,407].includes(response.statusCode || 0)) accessDenied = 'Proxy CONNECT failed: ' + response.statusCode;
          client.end(`HTTP/1.1 ${response.statusCode || 502} Proxy Rejected\r\n\r\n`); return;
        }
        opened = true;
        socket.setTimeout(0);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) socket.write(head);
        if (upstreamHead.length) client.write(upstreamHead);
        socket.on('error', () => client.destroy()); client.on('error', () => socket.destroy());
        client.once('close', () => socket.destroy()); socket.once('close', () => client.destroy());
        socket.pipe(client); client.pipe(socket);
      });
      req.on('error', (error: NodeJS.ErrnoException) => {
        if (!opened && ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error.code || '')
          && scheduleRetry(undefined, error.code)) return;
        client.destroy();
      }); req.end();
    };
    connect();
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  scope.signal?.addEventListener('abort', cancelPending, { once: true });
  try {
    scope.signal?.throwIfAborted();
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Proxy bridge unavailable');
    const result = await run('http://127.0.0.1:' + address.port);
    // Browsers also tunnel background services (for example Chrome messaging).
    // Their rejection must not replace an observed main-document response,
    // including a challenge or target error. Preserve that evidence for classification.
    const completed = result as { success?: boolean; statusCode?: number; actionResults?: { steps?: unknown[] }; challengeDetected?: boolean } | null;
    // Status and action evidence remain meaningful even when capture failed or
    // the browser closed. A background tunnel denial must not erase that failure.
    const hasDocumentEvidence = typeof completed?.statusCode === 'number'
      && completed.statusCode >= 200 && completed.statusCode <= 599;
    const hasActionEvidence = !!completed?.actionResults?.steps?.length;
    const preserveFailure = hasDocumentEvidence || hasActionEvidence || completed?.challengeDetected === true;
    if (endedSession && !preserveFailure) throw new Error(PROXY_SESSION_ENDED);
    if (accessDenied && !preserveFailure) throw new Error(accessDenied);
    return result;
  } finally {
    if (blockedConnections) logger.info('Blocked browser background proxy traffic', {
      hostname: 'optimizationguide-pa.googleapis.com', connections: blockedConnections,
    });
    scope.signal?.removeEventListener('abort', cancelPending);
    cancelPending();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
