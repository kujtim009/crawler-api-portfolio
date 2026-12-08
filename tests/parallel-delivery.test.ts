import http from 'http';
import express from 'express';
import type { AddressInfo } from 'net';
import { fetchRouter } from '../src/routes/fetch';
import { getGlobalInFlight } from '../src/services/orchestrator';

jest.mock('../src/services/distributed', () => ({ distributedEnabled: () => false }));
jest.mock('../src/services/request-log', () => ({ addRequestLog: async () => {} }));
// Persisted metrics are orthogonal to this test's HTTP-delivery contract.
jest.mock('../src/services/database', () => ({
  getPool: () => ({ query: async () => ({ rows: [], rowCount: 0 }) }),
}));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() }, errMsg: (e: Error) => e.message }));
jest.mock('../src/services/url-validator', () => ({ validateUrl: async (url: string) => ({ url: new URL(url), pinnedIp: '203.0.113.1' }) }));
jest.mock('../src/strategies/http-fetch', () => ({ httpFetch: async (req: any) => {
  await new Promise(resolve => setTimeout(resolve, 15));
  return { success: true, statusCode: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from('<p>Record ' + new URL(req.url).pathname.slice(1) + '</p>'), finalUrl: req.url,
    timings: { dns: 0, connect: 0, ttfb: 0, download: 0, total: 15 } };
} }));

test('100 HTTP calls at concurrency five receive complete correlated JSON bodies', async () => {
  const app = express(); app.use(express.json()); app.use(fetchRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const traces = new Set<string>();
  let complete = 0;
  try {
    await Promise.all(Array.from({ length: 5 }, async (_, lane) => {
      for (let i = lane; i < 100; i += 5) {
        const result = await new Promise<any>((resolve, reject) => {
          const body = JSON.stringify({ url: 'https://fixture.invalid/' + i, strategy: 'http_fetch', cache: { enabled: false }, budgets: { max_total_latency_ms: 1000 } });
          const req = http.request({ hostname: '127.0.0.1', port, path: '/v1/fetch/html', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
            const chunks: Buffer[] = [];
            res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
            res.on('end', () => { try { resolve({ status: res.statusCode, complete: res.complete, data: JSON.parse(Buffer.concat(chunks).toString()) }); } catch (error) { reject(error); } });
          });
          req.setTimeout(3000, () => req.destroy(new Error('Fixture response deadline exceeded')));
          req.on('error', reject); req.end(body);
        });
        expect(result.status).toBe(200); expect(result.complete).toBe(true);
        expect(result.data.html).toBe('<p>Record ' + i + '</p>');
        expect(traces.has(result.data.trace_id)).toBe(false); traces.add(result.data.trace_id); complete++;
      }
    }));
    expect(complete).toBe(100); expect(getGlobalInFlight()).toBe(0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
