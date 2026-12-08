import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import { config } from '../src/config';
import { fetchRouter } from '../src/routes/fetch';
import { fetchHtml } from '../src/services/orchestrator';
import { addRequestLog } from '../src/services/request-log';

jest.mock('../src/services/orchestrator', () => ({
  fetchHtml: jest.fn(),
}));

jest.mock('../src/services/request-log', () => ({
  addRequestLog: jest.fn(() => Promise.resolve()),
}));

describe('fetch route timeout contract', () => {
  let server: http.Server;
  let baseUrl: string;
  let originalTimeout: number;
  let originalMaxBudget: number;
  let originalBuffer: number;

  beforeAll(async () => {
    // The effective API response deadline is (request budget + apiResponseBufferMs),
    // with apiResponseTimeoutMs acting only as a floor. Configure all three so the
    // deadline is small (~75ms) for this stalled-waterfall contract test.
    originalTimeout = config.apiResponseTimeoutMs;
    originalMaxBudget = config.maxBudgetMs;
    originalBuffer = config.apiResponseBufferMs;
    config.apiResponseTimeoutMs = 50;
    config.maxBudgetMs = 50;
    config.apiResponseBufferMs = 25;

    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use(fetchRouter);

    server = app.listen(0);
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterAll(async () => {
    config.apiResponseTimeoutMs = originalTimeout;
    config.maxBudgetMs = originalMaxBudget;
    config.apiResponseBufferMs = originalBuffer;
    await new Promise<void>((resolve, reject) => {
      server.close(err => err ? reject(err) : resolve());
    });
  });

  it('returns a JSON 504 before a stalled waterfall completes', async () => {
    (fetchHtml as jest.Mock).mockReturnValue(new Promise(() => {}));

    const started = Date.now();
    const res = await fetch(`${baseUrl}/v1/fetch/html`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com' }),
    });
    const elapsed = Date.now() - started;
    const body = await res.json() as any;

    expect(res.status).toBe(504);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('x-fgx-response')).toBe('app-json');
    expect(body.error.code).toBe('TIMEOUT');
    expect((fetchHtml as jest.Mock).mock.calls[0][1].aborted).toBe(true);
    expect(body.retrieval.strategy).toBe('waterfall_timeout');
    expect(addRequestLog).toHaveBeenCalledWith(expect.objectContaining({
      strategy: 'waterfall_timeout',
      errorCode: 'TIMEOUT',
    }));
    expect(elapsed).toBeLessThan(1000);
  });

  it('returns JSON when the waterfall rejects unexpectedly', async () => {
    (fetchHtml as jest.Mock).mockRejectedValue(new Error('waterfall failed'));

    const res = await fetch(`${baseUrl}/v1/fetch/html`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com' }),
    });
    const body = await res.json() as any;

    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('x-fgx-response')).toBe('app-json');
    expect(body.error.code).toBe('INTERNAL_ERROR');
    expect(body.retrieval.strategy).toBe('waterfall_error');
    expect(addRequestLog).toHaveBeenCalledWith(expect.objectContaining({
      strategy: 'waterfall_error',
      errorCode: 'INTERNAL_ERROR',
    }));
  });

  it('logs a failed browser attempt as rendered and preserves action diagnostics', async () => {
    const actions = { total_actions: 1, completed: 0, failed: 1, total_duration_ms: 5,
      steps: [{ step: 0, type: 'fill', success: false, duration_ms: 5, error: 'Selector not found' }] };
    (fetchHtml as jest.Mock).mockResolvedValue({ trace_id: 'failed-browser', final_url: 'https://example.com',
      error: { code: 'FAILED_WITHIN_BUDGET', message: 'Selected action failed' },
      retrieval: { strategy: 'playwright_chromium', rendered: true, attempts: 1 }, actions_result: actions });
    const res = await fetch(`${baseUrl}/v1/fetch/html`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://example.com' }) });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ actions_result: actions });
    expect(addRequestLog).toHaveBeenCalledWith(expect.objectContaining({ rendered: true, attempts: 1 }));
  });
});
