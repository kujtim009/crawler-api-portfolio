import type { StrategyResult } from '../src/types';
import { fetchHtml } from '../src/services/orchestrator';
import { httpFetch } from '../src/strategies/http-fetch';
import { playwrightFetch } from '../src/strategies/playwright-fetch';
import { scraplingFetch } from '../src/strategies/scrapling-fetch';

jest.mock('../src/config', () => ({
  config: {
    proxyDc: 'http://datacenter.test', proxyResidential: 'http://residential.test',
    residentialProxyProvider: 'brightdata', rendererTimeoutMs: 30000, maxBudgetMs: 30000,
    maxRetries: 3, circuitBreakerThreshold: 10, maxResponseBytes: 1024 * 1024, logLevel: 'error',
  },
}));
jest.mock('../src/services/url-validator', () => ({
  validateUrl: jest.fn(async () => ({ hostname: 'catalog.test', pinnedIp: '192.0.2.1' })),
}));
jest.mock('../src/services/domain-intelligence', () => ({
  getDomainIntel: jest.fn(async () => ({ bestStrategy: null, failingStrategies: new Set() })),
  shouldSkipStrategy: jest.fn(() => false),
  recordStrategyOutcome: jest.fn(async () => undefined), updateSiteConfigOnSuccess: jest.fn(async () => undefined),
}));
jest.mock('../src/strategies/http-fetch', () => ({ httpFetch: jest.fn() }));
jest.mock('../src/strategies/playwright-fetch', () => ({ playwrightFetch: jest.fn() }));
jest.mock('../src/strategies/scrapling-fetch', () => ({ scraplingFetch: jest.fn(), scraplingEnabled: () => true }));

const url = 'https://catalog.test/records';
const sample: StrategyResult = {
  success: true, statusCode: 200, finalUrl: url, headers: { 'content-type': 'text/html' },
  body: Buffer.from('<html><body><article>Example catalog record</article></body></html>'),
  timings: { dns: 0, connect: 0, ttfb: 1, download: 0, total: 1 },
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(httpFetch).mockResolvedValue(sample);
  jest.mocked(playwrightFetch).mockResolvedValue(sample);
  jest.mocked(scraplingFetch).mockResolvedValue(sample);
});

test.each([
  ['render_fetch', 'puppeteer-chromium', 'none', true, true],
  ['render_fetch_dc_proxy', 'puppeteer-chromium', 'datacenter', false, false],
  ['render_fetch_res_proxy', 'puppeteer-chromium', 'residential', false, false],
  ['headful_render', 'puppeteer-chromium', 'none', false, true],
  ['headful_render_res_proxy', 'puppeteer-chromium', 'residential', false, true],
  ['scrapling_render_res_proxy', 'scrapling-chromium', 'residential', true, true],
  ['scrapling_headful_res_proxy', 'scrapling-chromium', 'residential', false, true],
] as const)('%s dispatches its configured engine, mode and proxy', async (strategy, engine, proxy, requested, expected) => {
  const response = await fetchHtml({ url, strategy, cache: { enabled: false }, render: { mode: 'auto', headful: requested } });
  expect(response).toMatchObject({
    status_code: 200, retrieval: { strategy, rendered: true, browser_engine: engine, proxy_type: proxy, proxy_used: proxy !== 'none', attempts: 1 },
  });
  const scrapling = engine === 'scrapling-chromium';
  const dispatch = scrapling ? scraplingFetch : playwrightFetch;
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
    render: expect.objectContaining({ headful: expected }),
  }), expect.objectContaining({
    ...(scrapling ? {} : { browserEngine: 'puppeteer' }),
    proxyUrl: proxy === 'none' ? '' : 'http://' + proxy + '.test',
  }));
  expect(scrapling ? playwrightFetch : scraplingFetch).not.toHaveBeenCalled();
  expect(httpFetch).not.toHaveBeenCalled();
});

test.each([{ method: 'POST' as const, body: 'q=sample' }, { headers: { 'X-Example': 'value' } }])(
  'rejects an unsupported initial Scrapling request before dispatch', async (options) => {
    const response = await fetchHtml({ url, ...options, strategy: 'scrapling_render_res_proxy', cache: { enabled: false } });
    expect(response).toMatchObject({ error: { code: 'INVALID_REQUEST', message: expect.stringContaining('initial GET') } });
    expect(scraplingFetch).not.toHaveBeenCalled();
  }
);

test('automatic dispatch stops at the first verification response across eligible strategies', async () => {
  jest.mocked(playwrightFetch).mockResolvedValue({ ...sample, success: false, challengeDetected: true, statusCode: 403 });
  const response = await fetchHtml({ url, cache: { enabled: false }, render: { mode: 'always' } });
  expect(response).toMatchObject({ error: { code: 'CHALLENGE_DETECTED' }, retrieval: { attempts: 1 } });
  expect(playwrightFetch).toHaveBeenCalledTimes(1);
  expect(scraplingFetch).not.toHaveBeenCalled();
  expect(httpFetch).not.toHaveBeenCalled();
});
