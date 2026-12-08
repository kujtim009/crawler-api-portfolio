import http from 'http';
import { gzipSync } from 'zlib';
import { AddressInfo } from 'net';
import { Socket } from 'net';
import { httpFetch } from '../src/strategies/http-fetch';
import { validateUrl } from '../src/services/url-validator';

jest.mock('../src/services/url-validator', () => ({
  validateUrl: jest.fn(async (url: string) => ({ url: new URL(url), pinnedIp: '127.0.0.1' })),
  validateRedirectUrl: jest.fn(),
}));

let server: http.Server;
let port: number;
let handler: http.RequestListener;
beforeAll(async () => {
  server = http.createServer((req, res) => handler(req, res));
  server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });

test('keep-alive reuse does not retain per-request connection timing listeners', async () => {
  const originalAgent = http.globalAgent;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  http.globalAgent = agent;
  const sockets = new Set<Socket>();
  const originalRequest = http.request;
  const requestSpy = jest.spyOn(http, 'request').mockImplementation((...args: any[]) => {
    const req = (originalRequest as any)(...args) as http.ClientRequest;
    req.once('socket', socket => sockets.add(socket));
    return req;
  });
  handler = (_req, res) => res.end('record');
  try {
    for (let i = 0; i < 15; i++) {
      const result = await httpFetch({ url: `http://127.0.0.1:${port}/keep-alive` });
      expect(result.success).toBe(true);
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(sockets.size).toBe(1);
    for (const socket of sockets) {
      expect(socket.listenerCount('lookup')).toBe(0);
      expect(socket.listenerCount('connect')).toBe(0);
    }
  } finally { requestSpy.mockRestore(); http.globalAgent = originalAgent; agent.destroy(); }
});

test('an HTTP target uses the configured forward proxy and absolute request URI', async () => {
  let path: string | undefined;
  let targetHost: string | undefined;
  handler = (req, res) => {
    path = req.url;
    targetHost = req.headers.host;
    res.end('proxy response');
  };
  const result = await httpFetch({ url: 'http://unresolvable.invalid/data' }, { proxyUrl: `http://127.0.0.1:${port}` });
  expect(result.error).toBeUndefined();
  expect(result.body?.toString()).toBe('proxy response');
  expect(path).toBe('http://127.0.0.1/data');
  expect(targetHost).toBe('unresolvable.invalid');
});

test('a total deadline aborts a response that never finishes', async () => {
  handler = (_req, res) => { res.writeHead(200); res.write('partial'); };
  const start = Date.now();
  const result = await httpFetch({ url: `http://127.0.0.1:${port}`, budgets: { max_total_latency_ms: 80 } });
  expect(result.success).toBe(false);
  expect(Date.now() - start).toBeLessThan(800);
});

test('compressed responses cannot expand beyond the configured byte limit', async () => {
  handler = (_req, res) => { res.setHeader('content-encoding', 'gzip'); res.end(gzipSync(Buffer.alloc(50000, 'x'))); };
  const result = await httpFetch({ url: `http://127.0.0.1:${port}` }, { maxResponseBytes: 1024 });
  expect(result.success).toBe(false);
  expect(result.error).toContain('Decompression failed');
});

test('cross-origin redirects revalidate DNS, clear authorization, and change POST on 303 to GET', async () => {
  let redirected: { method?: string; auth?: string; cookie?: string } = {};
  handler = (req, res) => {
    if (req.url === '/start') {
      res.writeHead(303, { location: `http://destination.invalid:${port}/records`, 'set-cookie': 'hostcookie=value; Path=/' });
      res.end();
    } else { redirected = { method: req.method, auth: req.headers.authorization, cookie: req.headers.cookie }; res.end('records'); }
  };
  const result = await httpFetch({ url: `http://source.invalid:${port}/start`, method: 'POST', body: 'query=data',
    headers: { Authorization: 'Bearer fixture', Cookie: 'manual=value' } }, { pinnedIp: '127.0.0.1' });
  expect(result.success).toBe(true);
  expect(validateUrl).toHaveBeenCalledWith(`http://destination.invalid:${port}/records`);
  expect(redirected).toEqual({ method: 'GET', auth: undefined, cookie: undefined });
  expect(result.cookies?.[0]).toMatchObject({ domain: 'source.invalid', hostOnly: true });
});

test('redirect cookies preserve distinct paths and are sent only to matching paths', async () => {
  let cookie: string | undefined;
  handler = (req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { location: '/records', 'set-cookie': ['id=root; Path=/', 'id=private; Path=/private'] }); res.end();
    } else { cookie = req.headers.cookie; res.end('records'); }
  };
  const result = await httpFetch({ url: `http://fixture.invalid:${port}/start` }, { pinnedIp: '127.0.0.1' });
  expect(result.cookies).toHaveLength(2);
  expect(cookie).toBe('id=root');
});
