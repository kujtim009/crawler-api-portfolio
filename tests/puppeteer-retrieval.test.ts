import { createServer, request, Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { playwrightFetch } from '../src/strategies/playwright-fetch';
import { validateUrl } from '../src/services/url-validator';

jest.mock('../src/services/url-validator', () => ({ validateUrl: jest.fn() }));

let site: Server;
let proxy: Server;
let origin: string;
let proxyUrl: string;
let port: number;
let submissions: string[];
let proxyPaths: string[];

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

beforeAll(async () => {
  site = createServer(async (req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/search') {
      res.setHeader('set-cookie', 'search_session=fixture; Path=/; HttpOnly');
      res.end('<form action="/results" method="post"><input name="name"><button>Search</button></form>');
    } else if (req.url === '/results' && req.method === 'POST') {
      const body: Buffer[] = [];
      for await (const chunk of req) body.push(chunk);
      submissions.push(Buffer.concat(body).toString());
      res.end('<article>First company</article><a rel="next" href="/second">Next page</a>');
    } else if (req.url === '/second' && req.headers.cookie?.includes('search_session=fixture')) {
      res.end('<article data-id="2">Second company</article>');
    } else if (req.url === '/report' && req.method === 'POST' && req.headers['x-fixture'] === 'report') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      res.end(Buffer.concat(chunks).toString() === 'query=annual' ? '<article>Annual report</article>' : 'Invalid query');
    } else {
      res.writeHead(403).end('Access denied');
    }
  });
  port = await listen(site);
  origin = 'http://catalog.test:' + port;
  (validateUrl as jest.Mock).mockImplementation(async (value: string) => {
    const parsed = new URL(value);
    // The proxy bridge represents CONNECT authorities as HTTPS URLs even
    // when the client establishes an HTTP tunnel to the local test server.
    if (parsed.host !== new URL(origin).host) throw new Error('Only the fixture origin is allowed');
    return { parsed, hostname: parsed.hostname, pinnedIp: '127.0.0.1' };
  });

  // Accept only the pinned fixture IP and port, as a real provider would see them.
  proxy = createServer((req, res) => {
    const url = new URL(req.url!);
    if (url.hostname !== '127.0.0.1' || url.port !== String(port)) {
      res.writeHead(403).end();
      return;
    }
    proxyPaths.push(url.pathname);
    const upstream = request(url, { method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode!, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  proxy.on('connect', (req, socket, head) => {
    if (req.url !== '127.0.0.1:' + port) { socket.destroy(); return; }
    proxyPaths.push('CONNECT ' + req.url);
    const connection = connect(port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) connection.write(head);
      connection.pipe(socket);
      socket.pipe(connection);
    });
    connection.on('error', () => socket.destroy());
    socket.on('error', () => connection.destroy());
    socket.on('close', () => connection.destroy());
  });
  proxyUrl = 'http://127.0.0.1:' + await listen(proxy);
});

beforeEach(() => { submissions = []; proxyPaths = []; });
afterAll(async () => {
  await Promise.all([proxy, site].map(server => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  }));
});

// A real desktop (or Xvfb) is required for headed browser launches.
const canShowWindow = process.platform !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
describe.each([
  ['render_fetch', false, false],
  ['render_fetch_dc_proxy', false, true],
  ['render_fetch_res_proxy', false, true],
  ['headful_render', true, false],
  ['headful_render_res_proxy', true, true],
] as const)('%s', (_strategy, headful, proxied) => {
  (headful && !canShowWindow ? test.skip : test)('posts the search once and returns the next-page record', async () => {
    const result = await playwrightFetch({
      url: origin + '/search', render: { mode: 'always', headful, wait_for_selector: 'article[data-id="2"]' },
      budgets: { max_total_latency_ms: 45000 },
      actions: [
        { type: 'fill', selector: 'input[name=name]', value: 'Sample Company' },
        { type: 'click', selector: 'button' },
        { type: 'click', selector: 'a[rel=next]' },
      ],
    }, { browserEngine: 'puppeteer', proxyUrl: proxied ? proxyUrl : undefined });
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.finalUrl).toBe(origin + '/second');
    expect(result.actionResults?.completed).toBe(3);
    expect(result.body?.toString()).toContain('Second company');
    expect(result.body?.toString()).not.toContain('First company');
    expect(submissions).toEqual(['name=Sample+Company']);
    expect(result.cookies?.some(cookie => cookie.name === 'search_session')).toBe(true);
    if (proxied) expect(proxyPaths).toEqual(expect.arrayContaining(['/search', '/results', '/second']));
    else expect(proxyPaths).toEqual([]);
  }, 50000);
});

test('stops on an access denial before running any actions', async () => {
  const result = await playwrightFetch({
    url: origin + '/denied', actions: [{ type: 'click', selector: 'button' }],
  }, { browserEngine: 'puppeteer' });
  expect(result.success).toBe(false);
  expect(result.statusCode).toBe(403);
  expect(result.actionResults).toBeUndefined();
  expect(submissions).toEqual([]);
}, 50000);

test('the first document POST with caller headers uses the guarded proxy', async () => {
  const result = await playwrightFetch({
    url: origin + '/report', method: 'POST', headers: { 'x-fixture': 'report' }, body: 'query=annual',
  }, { browserEngine: 'puppeteer', proxyUrl });
  expect(result.error).toBeUndefined();
  expect(result.success).toBe(true);
  expect(result.body?.toString()).toContain('Annual report');
  expect(proxyPaths.some(route => route === '/report' || route === 'CONNECT 127.0.0.1:' + port)).toBe(true);
}, 50000);
