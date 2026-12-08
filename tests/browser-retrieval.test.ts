import { createServer, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { playwrightFetch } from '../src/strategies/playwright-fetch';
import { validateUrl } from '../src/services/url-validator';

// Only this local fixture origin may pass through the test proxy.
jest.mock('../src/services/url-validator', () => ({ validateUrl: jest.fn() }));

let target: Server;
let origin: string;
let submitted: string[];

beforeAll(async () => {
  target = createServer(async (req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url === '/search') {
      res.end('<form action="/results" method="post"><input name="q"><button>Search</button></form>');
    } else if (req.url === '/results' && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      submitted.push(Buffer.concat(chunks).toString('utf8'));
      res.end('<article>Record 101</article><a rel="next" href="/next">Next</a>');
    } else if (req.url === '/next') {
      res.end('<article data-key="202">Record 202</article>');
    } else {
      res.writeHead(403).end('<p>Access denied</p>');
    }
  });
  await new Promise<void>(done => target.listen(0, '127.0.0.1', done));
  origin = 'http://catalog.test:' + (target.address() as AddressInfo).port;
  (validateUrl as jest.Mock).mockImplementation(async (value: string) => {
    const parsed = new URL(value);
    if (parsed.origin !== origin) throw new Error('Outside the fixture');
    return { parsed, pinnedIp: '127.0.0.1', hostname: parsed.hostname };
  });
});
beforeEach(() => { submitted = []; });
afterAll(async () => {
  target.closeAllConnections();
  await new Promise<void>(done => target.close(() => done()));
});

test.each(['chromium', 'firefox'] as const)('%s returns the distinct second page after submitting the form', async browserEngine => {
  const url = origin + '/search';
  const result = await playwrightFetch({
    url, actions_strict: true, budgets: { max_total_latency_ms: 45000 },
    actions: [
      { type: 'fill', selector: 'input[name=q]', value: 'fixture value' },
      { type: 'click', selector: 'button' },
      { type: 'wait_for_selector', selector: 'a[rel=next]' },
      { type: 'click', selector: 'a[rel=next]' },
    ],
    render: { mode: 'always', max_wait_ms: 45000, wait_for_selector: 'article[data-key="202"]' },
  }, { browserEngine });
  expect(result.error).toBeUndefined();
  expect(result.success).toBe(true);
  expect(result.statusCode).toBe(200);
  expect(result.finalUrl).toBe(origin + '/next');
  expect(result.actionResults?.completed).toBe(4);
  expect(result.body?.toString()).toContain('Record 202');
  expect(result.body?.toString()).not.toContain('Record 101');
  expect(submitted).toEqual(['q=fixture+value']);
}, 50000);

test('an access-denied document is returned as a failure before performing actions', async () => {
  const result = await playwrightFetch({
    url: origin + '/denied', actions: [{ type: 'click', selector: '#missing' }],
    budgets: { max_total_latency_ms: 10000 },
  });
  expect(result.success).toBe(false);
  expect(result.statusCode).toBe(403);
  expect(result.actionResults).toBeUndefined();
  expect(submitted).toHaveLength(0);
}, 15000);
