import { proxySessionEnded, PROXY_SESSION_ENDED } from '../services/proxy-rejection';
import * as https from 'https';
import * as http from 'http';
import * as net from 'net';
import * as tls from 'tls';
import { URL } from 'url';
import { config } from '../config';
import { FetchRequest, StrategyResult, FetchTimings, SessionCookie, SessionContext } from '../types';
import { validateRedirectUrl, validateUrl } from '../services/url-validator';
import { logger, errMsg } from '../utils/logger';
import { executionScope, remainingMs, onAbort } from '../services/execution';

export interface HttpFetchOptions {
  proxyUrl?: string;
  timeoutMs?: number;
  maxRedirects?: number;
  maxResponseBytes?: number;
  sessionContext?: SessionContext;
  /** Pre-resolved IP to pin connections to, preventing DNS rebinding attacks */
  pinnedIp?: string;
}

export async function httpFetch(
  request: FetchRequest,
  options: HttpFetchOptions = {}
): Promise<StrategyResult> {
  const scope = executionScope(request, request.signal);
  try { return await httpFetchInner({ ...request, signal: scope.signal, deadlineAt: scope.deadlineAt }, options); }
  finally { scope.dispose(); }
}

async function httpFetchInner(request: FetchRequest, options: HttpFetchOptions): Promise<StrategyResult> {
  const remainingBudgetMs = request.budgets?.max_total_latency_ms;
  const timeoutMs = options.timeoutMs || Math.min(config.defaultTimeoutMs, remainingBudgetMs ?? config.defaultTimeoutMs);
  const maxRedirects = options.maxRedirects ?? request.policy?.max_redirects ?? config.maxRedirects;
  const maxResponseBytes = options.maxResponseBytes ?? request.policy?.max_response_bytes ?? config.maxResponseBytes;

  const timings: FetchTimings = { dns: 0, connect: 0, ttfb: 0, download: 0, total: 0 };
  const startTime = Date.now();

  let currentUrl = request.url;
  let redirectCount = 0;
  let pinnedIp = options.pinnedIp;
  const tunnelRetry = { remaining: 2 };

  // Build a cookie jar from session context
  let cookieJar: SessionCookie[] = options.sessionContext?.cookies ? [...options.sessionContext.cookies] : [];

  while (true) {
    try {
      request.signal?.throwIfAborted();
      if (!pinnedIp) pinnedIp = (await validateUrl(currentUrl)).pinnedIp;
      const result = await doFetch(currentUrl, { ...request, url: currentUrl }, remainingMs(request, timeoutMs), maxResponseBytes, timings, options.proxyUrl, cookieJar, options.sessionContext, pinnedIp, tunnelRetry);
      mergeCookies(cookieJar, parseSetCookieHeaders(result.headers, currentUrl));

      // Handle redirects
      if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
        const location = result.headers['location'];
        if (!location) {
          return { ...result, timings: finishTimings(timings, startTime) };
        }

        redirectCount++;
        const absoluteUrl = new URL(location, currentUrl).toString();

        try {
          validateRedirectUrl(absoluteUrl, new URL(currentUrl).hostname, redirectCount, maxRedirects);
        } catch (err) {
          return {
            success: false,
            statusCode: result.statusCode,
            headers: result.headers,
            body: result.body,
            finalUrl: currentUrl,
            timings: finishTimings(timings, startTime),
            error: errMsg(err),
          };
        }

        const destination = await validateUrl(absoluteUrl);
        pinnedIp = destination.pinnedIp;
        if (new URL(currentUrl).origin !== new URL(absoluteUrl).origin) {
          const headers = Object.fromEntries(Object.entries(request.headers || {}).filter(([key]) => !['authorization', 'cookie', 'proxy-authorization'].includes(key.toLowerCase())));
          request = { ...request, headers };
        }
        if (result.statusCode === 303 && request.method !== 'HEAD' || ([301, 302].includes(result.statusCode) && request.method === 'POST')) {
          request = { ...request, method: 'GET', body: undefined,
            headers: Object.fromEntries(Object.entries(request.headers || {}).filter(([key]) => !['content-length','content-type'].includes(key.toLowerCase()))) };
        }
        currentUrl = absoluteUrl;
        continue;
      }

      // Capture Set-Cookie headers from response
      const responseCookies = parseSetCookieHeaders(result.headers, currentUrl);
      mergeCookies(cookieJar, responseCookies);

      return {
        ...result,
        finalUrl: currentUrl,
        timings: finishTimings(timings, startTime),
        cookies: cookieJar.length > 0 ? cookieJar : undefined,
      };
    } catch (err) {
      return {
        success: false,
        statusCode: 0,
        headers: {},
        body: null,
        finalUrl: currentUrl,
        timings: finishTimings(timings, startTime),
        error: errMsg(err),
      };
    }
  }
}

function buildHeaders(
  request: FetchRequest,
  cookieJar?: SessionCookie[],
  sessionContext?: SessionContext
): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': 'CrawlerAPI/1.0',
    Accept: 'text/html,application/xhtml+xml,application/json,*/*;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br',
    ...request.headers,
  };

  // Inject session cookies
  if (cookieJar && cookieJar.length > 0) {
    const cookieStr = buildCookieHeader(cookieJar, request.url);
    if (cookieStr) headers['Cookie'] = cookieStr;
  }

  // Set Referer from session's previous URL
  if (sessionContext?.referrer && new URL(sessionContext.referrer).origin === new URL(request.url).origin) {
    headers['Referer'] = sessionContext.referrer;
  }

  return headers;
}

/**
 * Establish an HTTP CONNECT tunnel and return the raw TCP socket.
 * Used by both BPM and authenticated proxy paths.
 */
class ProxyConnectRejection extends Error {
  constructor(readonly status: number, statusMessage: string, readonly cooldown: boolean, readonly sessionEnded = false) {
    super(sessionEnded ? PROXY_SESSION_ENDED : `Proxy CONNECT failed: ${status} ${statusMessage}`);
  }
}

async function createProxyConnect(
  targetHost: string, targetPort: number, proxyUrl: string, timeoutMs: number,
  signal: AbortSignal | undefined, retry: { remaining: number },
): Promise<net.Socket> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { return await connectProxyOnce(targetHost, targetPort, proxyUrl, Math.max(1, deadline - Date.now()), signal); }
    catch (error) {
      const rejection = error instanceof ProxyConnectRejection;
      const code = (error as NodeJS.ErrnoException)?.code;
      const transient = rejection ? !error.cooldown && !error.sessionEnded && [502,503,504,522].includes(error.status)
        : ['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EAI_AGAIN'].includes(code || '');
      const delayMs = (3 - retry.remaining) * 1000;
      if (!transient || retry.remaining <= 0 || deadline - Date.now() <= delayMs) throw error;
      signal?.throwIfAborted();
      retry.remaining--;
      logger.warn('Retrying unopened HTTP proxy tunnel', { status: rejection ? error.status : undefined, code, delayMs });
      // No target bytes were sent. Keep one shared allowance across redirects.
      await new Promise<void>((resolve, reject) => {
        let removeAbort = () => {};
        const timer = setTimeout(() => { removeAbort(); resolve(); }, delayMs);
        removeAbort = onAbort(signal, () => {
          clearTimeout(timer); removeAbort(); reject(signal?.reason || new Error('Request cancelled'));
        });
      });
      signal?.throwIfAborted();
      if (Date.now() >= deadline) throw new Error('Proxy CONNECT deadline exceeded');
    }
  }
}

function connectProxyOnce(
  targetHost: string,
  targetPort: number,
  proxyUrl: string,
  timeoutMs: number, signal?: AbortSignal
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl);
    const proxyAuth = proxy.username && proxy.password
      ? Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')
      : '';

    const connectReq = (proxy.protocol === 'https:' ? https : http).request({
      hostname: proxy.hostname,
      // The CONNECT Host header names the target, not this TLS peer.
      ...(proxy.protocol === 'https:' ? { servername: proxy.hostname } : {}),
      port: parseInt(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      signal,
      path: `${targetHost}:${targetPort}`,
      headers: {
        'Host': `${targetHost}:${targetPort}`,
        ...(proxyAuth ? { 'Proxy-Authorization': `Basic ${proxyAuth}` } : {}),
      },
      timeout: timeoutMs,
    });

    connectReq.on('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new ProxyConnectRejection(response.statusCode || 0, response.statusMessage || '', response.headers['retry-after'] !== undefined, proxySessionEnded(response.statusCode, response.headers['x-error-message'])));
        return;
      }
      resolve(socket);
    });

    connectReq.on('timeout', () => {
      connectReq.destroy(Object.assign(new Error(`Proxy CONNECT timeout after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
    });

    connectReq.on('error', reject);
    connectReq.end();
  });
}

/**
 * Wrap a raw CONNECT socket in TLS for both local and authenticated proxies.
 */
function wrapTls(
  socket: net.Socket,
  targetHost: string, timeoutMs: number, signal?: AbortSignal,
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect({
      host: targetHost,
      socket,
      servername: targetHost,
      rejectUnauthorized: config.proxyRejectUnauthorized !== false,
      ALPNProtocols: ['http/1.1'],
    }, () => {
      resolve(tlsSocket);
    });
    const removeAbort = onAbort(signal, () => tlsSocket.destroy(new Error('Request cancelled')));
    tlsSocket.setTimeout(timeoutMs, () => tlsSocket.destroy(new Error('TLS handshake timeout')));
    tlsSocket.once('secureConnect', () => tlsSocket.setTimeout(0));
    tlsSocket.once('close', removeAbort);
    tlsSocket.on('error', reject);
  });
}

function doFetch(
  url: string,
  request: FetchRequest,
  timeoutMs: number,
  maxResponseBytes: number,
  timings: FetchTimings,
  proxyUrl?: string,
  cookieJar?: SessionCookie[],
  sessionContext?: SessionContext,
  pinnedIp?: string,
  tunnelRetry = { remaining: 2 },
): Promise<StrategyResult> {
  const parsed = new URL(url);
  const isHttps = parsed.protocol === 'https:';
  const headers = buildHeaders(request, cookieJar, sessionContext);
  headers['Host'] = parsed.host;

  const method = request.method || 'GET';
  const body = request.body;

  // Set Content-Length when body is present (required for POST/PUT/PATCH)
  if (body) {
    headers['Content-Length'] = Buffer.byteLength(body, 'utf-8').toString();
  }

  // If proxy is provided and target is HTTPS, use CONNECT tunnel
  if (proxyUrl && isHttps) {
    return doProxiedFetch(parsed, headers, method, timeoutMs, maxResponseBytes, timings, proxyUrl, body, request.signal, tunnelRetry, pinnedIp);
  }

  if (proxyUrl) {
    const proxy = new URL(proxyUrl);
    return new Promise((resolve, reject) => {
      const absolute = new URL(parsed.href);
      if (pinnedIp) absolute.hostname = net.isIPv6(pinnedIp) ? '[' + pinnedIp + ']' : pinnedIp;
      const proxyHeaders: Record<string, string> = { ...headers, Host: parsed.host };
      if (proxy.username) proxyHeaders['Proxy-Authorization'] = 'Basic ' + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64');
      const start = Date.now();
      const req = (proxy.protocol === 'https:' ? https : http).request({ hostname: proxy.hostname, port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80), path: absolute.href,
        method, headers: proxyHeaders, signal: request.signal, timeout: timeoutMs }, res => {
          handleResponse(res, req, start, timings, maxResponseBytes, resolve, reject);
        });
      req.on('timeout', () => req.destroy(new Error('Proxy request timeout')));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  // Direct fetch (no proxy, or HTTP target) — use pinned IP to prevent DNS rebinding
  return doDirectFetch(parsed, headers, method, timeoutMs, maxResponseBytes, timings, isHttps, pinnedIp, body, request.signal);
}

function doDirectFetch(
  parsed: URL,
  headers: Record<string, string>,
  method: string,
  timeoutMs: number,
  maxResponseBytes: number,
  timings: FetchTimings,
  isHttps: boolean,
  pinnedIp?: string,
  body?: string, signal?: AbortSignal
): Promise<StrategyResult> {
  return new Promise((resolve, reject) => {
    // Use pinned IP from URL validation to prevent DNS rebinding (TOCTOU) attacks.
    // The Host header is already set to the original hostname for correct virtual hosting.
    const connectHostname = pinnedIp || parsed.hostname;

    const options: https.RequestOptions = {
      hostname: connectHostname,
      signal,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method,
      headers,
      timeout: timeoutMs,
      ...(isHttps ? { ALPNProtocols: ['http/1.1'] } : {}),
      // When using pinned IP, set servername for correct SNI/TLS certificate validation
      ...(pinnedIp && isHttps ? { servername: parsed.hostname } : {}),
    };

    const dnsStart = Date.now();
    const transport = isHttps ? https : http;

    const req = transport.request(options, (res) => {
      handleResponse(res, req, dnsStart, timings, maxResponseBytes, resolve, reject);
    });

    req.once('socket', (socket) => {
      // A reused keep-alive socket will not emit lookup/connect again.
      if (!socket.connecting) return;
      const onLookup = () => { timings.dns = Date.now() - dnsStart; };
      const onConnect = () => { timings.connect = Date.now() - dnsStart - timings.dns; };
      socket.once('lookup', onLookup);
      socket.once('connect', onConnect);
      // Pinned-IP connections never emit lookup; failed connections may emit neither.
      req.once('close', () => {
        socket.off('lookup', onLookup);
        socket.off('connect', onConnect);
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Request timeout after ${timeoutMs}ms`));
    });

    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function doProxiedFetch(
  parsed: URL,
  headers: Record<string, string>,
  method: string,
  timeoutMs: number,
  maxResponseBytes: number,
  timings: FetchTimings,
  proxyUrl: string,
  body?: string, signal?: AbortSignal, tunnelRetry = { remaining: 2 }, pinnedIp?: string,
): Promise<StrategyResult> {
  return (async () => {
    const start = Date.now();
    const targetPort = parseInt(parsed.port) || 443;
    const raw = await createProxyConnect(pinnedIp && net.isIPv6(pinnedIp) ? "[" + pinnedIp + "]" : (pinnedIp || parsed.hostname), targetPort, proxyUrl, timeoutMs, signal, tunnelRetry);
    let socket: tls.TLSSocket;
    try { socket = await wrapTls(raw, parsed.hostname, Math.max(1, timeoutMs - (Date.now() - start)), signal); }
    catch (error) { raw.destroy(); throw error; }
    timings.connect = Date.now() - start;
    // Explicit agent ensures this TLS connection is used, with no second handshake.
    const agent = new https.Agent({ keepAlive: false });
    agent.createConnection = () => socket;
    return new Promise<StrategyResult>((resolve, reject) => {
      const req = https.request({ hostname: parsed.hostname, port: targetPort,
        path: parsed.pathname + parsed.search, method, headers, agent, signal,
        timeout: Math.max(1, timeoutMs - (Date.now() - start)) }, res => {
          handleResponse(res, req, start, timings, maxResponseBytes, resolve, reject);
        });
      req.once('close', () => { socket.destroy(); agent.destroy(); });
      req.on('timeout', () => req.destroy(new Error('Proxy request timeout')));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  })();
}

function handleResponse(
  res: http.IncomingMessage,
  req: http.ClientRequest,
  dnsStart: number,
  timings: FetchTimings,
  maxResponseBytes: number,
  resolve: (value: StrategyResult) => void,
  reject: (reason: Error) => void
): void {
  timings.ttfb = Date.now() - dnsStart;

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  res.on('data', (chunk: Buffer) => {
    totalBytes += chunk.length;
    if (totalBytes > maxResponseBytes) {
      req.destroy(new Error(`Response exceeds max size of ${maxResponseBytes} bytes`));
      return;
    }
    chunks.push(chunk);
  });

  res.on('end', () => {
    timings.download = Date.now() - dnsStart - timings.ttfb;
    const body = Buffer.concat(chunks);

    const encoding = res.headers['content-encoding'];
    decompressBody(body, encoding, maxResponseBytes)
      .then(decompressed => {
        const responseHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(res.headers)) {
          if (value) {
            responseHeaders[key] = Array.isArray(value) ? value.join(', ') : value;
          }
        }

        resolve({
          success: res.statusCode! >= 200 && res.statusCode! < 300,
          statusCode: res.statusCode || 0,
          headers: responseHeaders,
          body: decompressed,
          finalUrl: '',
          timings: { ...timings },
        });
      })
      .catch(err => {
        reject(new Error(`Decompression failed: ${err.message}`));
      });
  });

  res.on('error', reject);
}

async function decompressBody(body: Buffer, encoding: string | undefined, maxOutputLength: number): Promise<Buffer> {
  if (!encoding || body.length === 0) return body;

  const { promisify } = await import('util');
  const zlib = await import('zlib');

  switch (encoding.toLowerCase()) {
    case 'gzip':
      return promisify(zlib.gunzip)(body, { maxOutputLength });
    case 'deflate':
      return promisify(zlib.inflate)(body, { maxOutputLength });
    case 'br':
      return promisify(zlib.brotliDecompress)(body, { maxOutputLength });
    default:
      return body;
  }
}

function finishTimings(timings: FetchTimings, startTime: number): FetchTimings {
  timings.total = Date.now() - startTime;
  return { ...timings };
}

// ---------------------------------------------------------------------------
// Cookie helpers for session persistence
// ---------------------------------------------------------------------------

/**
 * Parse Set-Cookie headers from an HTTP response into SessionCookie objects.
 */
function parseSetCookieHeaders(headers: Record<string, string>, requestUrl: string): SessionCookie[] {
  const cookies: SessionCookie[] = [];
  // set-cookie may be a single string or semicolon-joined (Node lowercases header names)
  const raw = headers['set-cookie'];
  if (!raw) return cookies;

  // In Node's http module, multiple Set-Cookie headers get joined with ', '
  // but cookie values can contain commas (expires=Thu, 01 Dec...).
  // Split on ', ' only when followed by a token= pattern (new cookie start).
  const parts = raw.split(/,\s*(?=[A-Za-z0-9_\-]+=)/);

  const defaultDomain = new URL(requestUrl).hostname;

  for (const part of parts) {
    try {
      const segments = part.split(';').map(s => s.trim());
      const [nameValue, ...attrs] = segments;
      const eqIdx = nameValue.indexOf('=');
      if (eqIdx < 0) continue;

      const name = nameValue.substring(0, eqIdx).trim();
      const value = nameValue.substring(eqIdx + 1).trim();
      if (!name) continue;

      const cookie: SessionCookie = {
        name,
        value,
        domain: defaultDomain,
        path: new URL(requestUrl).pathname.replace(/\/[^/]*$/, '') || '/',
        hostOnly: true,
      };

      for (const attr of attrs) {
        const [aKey, ...aValParts] = attr.split('=');
        const aName = aKey.trim().toLowerCase();
        const aVal = aValParts.join('=').trim();

        switch (aName) {
          case 'domain':
            cookie.domain = (aVal.startsWith('.') ? aVal.substring(1) : aVal).toLowerCase();
            cookie.hostOnly = false;
            break;
          case 'path':
            cookie.path = aVal || '/';
            break;
          case 'expires':
            cookie.expires = new Date(aVal).getTime() || undefined;
            break;
          case 'max-age': {
            const seconds = parseInt(aVal, 10);
            if (!isNaN(seconds)) cookie.expires = Date.now() + seconds * 1000;
            break;
          }
          case 'httponly':
            cookie.httpOnly = true;
            break;
          case 'secure':
            cookie.secure = true;
            break;
          case 'samesite':
            if (['strict', 'lax', 'none'].includes(aVal.toLowerCase())) {
              cookie.sameSite = aVal.charAt(0).toUpperCase() + aVal.slice(1).toLowerCase() as SessionCookie['sameSite'];
            }
            break;
        }
      }

      if (defaultDomain === cookie.domain || defaultDomain.endsWith('.' + cookie.domain)) cookies.push(cookie);
    } catch {
      // Skip malformed cookies
    }
  }

  return cookies;
}

/**
 * Merge new cookies into an existing cookie jar (override by name+domain).
 */
function mergeCookies(jar: SessionCookie[], newCookies: SessionCookie[]): void {
  for (const c of newCookies) {
    const key = `${c.name}|${c.domain}|${c.path}`;
    const idx = jar.findIndex(existing => `${existing.name}|${existing.domain}|${existing.path}` === key);
    if (idx >= 0) {
      jar[idx] = c;
    } else {
      jar.push(c);
    }
  }
}

/**
 * Build a Cookie header string from the cookie jar, filtered to cookies
 * matching the request URL's domain and path.
 */
function buildCookieHeader(jar: SessionCookie[], requestUrl: string): string {
  const parsed = new URL(requestUrl);
  const hostname = parsed.hostname;
  const path = parsed.pathname;
  const now = Date.now();

  const matching = jar.filter(c => {
    // Domain match: cookie domain should be a suffix of the request hostname
    if (hostname !== c.domain && (c.hostOnly || !hostname.endsWith('.' + c.domain))) return false;
    if (c.secure && parsed.protocol !== 'https:') return false;
    // Path match
    if (path !== c.path && !(path.startsWith(c.path) && (c.path.endsWith('/') || path[c.path.length] === '/'))) return false;
    // Expiry check
    if (c.expires && c.expires < now) return false;
    return true;
  });

  return matching.map(c => `${c.name}=${c.value}`).join('; ');
}
