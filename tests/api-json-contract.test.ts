import http from 'http';
import type { AddressInfo } from 'net';
import { gzipSync, deflateSync, brotliCompressSync } from 'node:zlib';

process.env.API_KEYS = 'test-key';
process.env.RATE_LIMIT_MAX = '10000';
process.env.GLOBAL_RATE_LIMIT_MAX = '10000';
process.env.API_RESPONSE_TIMEOUT_MS = '5000';

type TestResponse = {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: any;
};

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  const { app } = await import('../src/index');
  server = app.listen(0);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (!server) return;
  await new Promise<void>((resolve, reject) => {
    server.close(err => err ? reject(err) : resolve());
  });
});

function request(
  method: string,
  path: string,
  body?: string | Buffer,
  headers: Record<string, string> = {},
): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Length': Buffer.byteLength(body).toString() } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8');
        let json: any = null;
        try {
          json = JSON.parse(text);
        } catch {
          // Assertions below require JSON, keep the raw body for diagnostics.
        }
        resolve({
          statusCode: res.statusCode || 0,
          headers: res.headers,
          body: text,
          json,
        });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function expectJsonError(res: TestResponse, statusCode: number, code: string): void {
  expect(res.statusCode).toBe(statusCode);
  expect(res.headers['content-type']).toContain('application/json');
  expect(res.headers['x-fgx-response']).toBe('app-json');
  expect(res.json).toBeTruthy();
  expect(res.json.error).toMatchObject({ code });
}

describe('API JSON contract', () => {
  it.each([
    ['gzip', gzipSync], ['deflate', deflateSync], ['br', brotliCompressSync],
  ] as const)('parses %s request bodies before enforcing authentication', async (encoding, compress) => {
    const res = await request('POST', '/v1/fetch/html', compress(Buffer.from('{"url":"https://example.com"}')), {
      'Content-Type': 'application/json', 'Content-Encoding': encoding,
    });
    expectJsonError(res, 401, 'AUTH_REQUIRED');
  });

  it('keeps responding after trailing bytes in a compressed request', async () => {
    const encoded = Buffer.concat([gzipSync(Buffer.from('{"url":"https://example.com"}')), Buffer.from('invalid trailing bytes')]);
    const rejected = await request('POST', '/v1/fetch/html', encoded, {
      'Content-Type': 'application/json', 'Content-Encoding': 'gzip',
    });
    expectJsonError(rejected, 400, 'INVALID_REQUEST');
    const next = await request('POST', '/v1/fetch/html', '{"url":"https://example.com"}', { 'Content-Type': 'application/json' });
    expectJsonError(next, 401, 'AUTH_REQUIRED');
  });

  it('returns JSON for malformed request bodies', async () => {
    const res = await request('POST', '/v1/fetch/html', '{"url":', {
      'Content-Type': 'application/json',
      'X-API-Key': 'test-key',
    });

    expectJsonError(res, 400, 'INVALID_REQUEST');
  });

  it('returns JSON for empty request bodies', async () => {
    const res = await request('POST', '/v1/fetch/html', undefined, {
      'X-API-Key': 'test-key',
    });

    expectJsonError(res, 400, 'INVALID_REQUEST');
  });

  it('returns JSON for unsupported content types', async () => {
    const res = await request('POST', '/v1/fetch/html', 'url=https://example.com', {
      'Content-Type': 'text/plain',
      'X-API-Key': 'test-key',
    });

    expectJsonError(res, 415, 'UNSUPPORTED_MEDIA_TYPE');
  });

  it('returns JSON for non-object JSON bodies', async () => {
    const res = await request('POST', '/v1/fetch/html', 'null', {
      'Content-Type': 'application/json',
      'X-API-Key': 'test-key',
    });

    expectJsonError(res, 400, 'INVALID_REQUEST');
  });

  it('returns JSON for oversized request bodies', async () => {
    const oversized = JSON.stringify({
      url: 'https://example.com',
      body: 'x'.repeat(1024 * 1024 + 1),
      method: 'POST',
    });

    const res = await request('POST', '/v1/fetch/html', oversized, {
      'Content-Type': 'application/json',
      'X-API-Key': 'test-key',
    });

    expectJsonError(res, 413, 'PAYLOAD_TOO_LARGE');
  });

  it('returns JSON for missing API keys', async () => {
    const res = await request('POST', '/v1/fetch/html', JSON.stringify({ url: 'https://example.com' }), {
      'Content-Type': 'application/json',
    });

    expectJsonError(res, 401, 'AUTH_REQUIRED');
  });

  it('returns JSON for unsupported methods on the fetch endpoint', async () => {
    const res = await request('GET', '/v1/fetch/html', undefined, {
      'X-API-Key': 'test-key',
    });

    expectJsonError(res, 405, 'METHOD_NOT_ALLOWED');
  });

  it('returns JSON for unknown API routes', async () => {
    const res = await request('POST', '/v1/unknown', JSON.stringify({}), {
      'Content-Type': 'application/json',
      'X-API-Key': 'test-key',
    });

    expectJsonError(res, 404, 'NOT_FOUND');
  });
});
