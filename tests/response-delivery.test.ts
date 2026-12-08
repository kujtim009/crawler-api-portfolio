import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import express from 'express';
import compression from 'compression';
import { observeResponseDelivery } from '../src/utils/response-delivery';
import { logger } from '../src/utils/logger';

jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn() } }));
const trace = '2971ea1b-ded7-4705-b880-f9222c66b9f7';
const body = JSON.stringify({ trace_id: trace, html: 'License result é '.repeat(8000) });
let origin: http.Server;
let base: string;
const pause = () => new Promise(resolve => setTimeout(resolve, 30));

beforeAll(async () => {
  const app = express();
  app.use(compression());
  app.get('/result', (req, res) => {
    observeResponseDelivery(req, res)(trace, Buffer.byteLength(body));
    res.type('json').send(body);
  });
  app.get('/unfinished', (req, res) => {
    observeResponseDelivery(req, res)(trace, Buffer.byteLength(body));
    res.type('json').flushHeaders();
  });
  origin = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => origin.once('listening', resolve));
  base = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;
});
beforeEach(() => jest.clearAllMocks());
afterAll(async () => { origin.closeAllConnections(); await new Promise<void>(resolve => origin.close(() => resolve())); });

test.each(['identity', 'gzip'])('records origin finish for complete %s JSON without changing bytes', async encoding => {
  const result = await new Promise<{ headers: http.IncomingHttpHeaders; bytes: Buffer }>((resolve, reject) => {
    http.get(base + '/result', { headers: { 'Accept-Encoding': encoding, 'CF-Ray': 'a4b6dcbfeefe3793-OTP' } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ headers: res.headers, bytes: Buffer.concat(chunks) }));
      res.on('error', reject);
    }).on('error', reject);
  });
  await pause();
  expect((encoding === 'gzip' ? gunzipSync(result.bytes) : result.bytes).toString()).toBe(body);
  expect(result.headers['x-fgx-trace-id']).toBe(trace);
  expect(logger.info).toHaveBeenCalledTimes(1);
  expect(logger.info).toHaveBeenCalledWith('Fetch response finished at origin', expect.objectContaining({ traceId: trace, cfRay: 'a4b6dcbfeefe3793-OTP', jsonBytes: Buffer.byteLength(body), writableFinished: true, contentEncoding: encoding }));
  expect(logger.warn).not.toHaveBeenCalled();
});

test('logs a connection lost after headers as unfinished, retaining the trace without secrets', async () => {
  await new Promise<void>((resolve, reject) => {
    http.get(base + '/unfinished', { headers: { 'CF-Ray': 'untrusted secret', 'x-api-key': 'private-key', Cookie: 'private-cookie' } }, res => {
      expect(res.headers['x-fgx-trace-id']).toBe(trace);
      res.destroy();
      resolve();
    }).on('error', reject);
  });
  await pause();
  expect(logger.info).not.toHaveBeenCalled();
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith('Fetch response closed before finish', expect.objectContaining({ traceId: trace, writableFinished: false, cfRay: undefined }));
  expect(JSON.stringify((logger.warn as jest.Mock).mock.calls)).not.toMatch(/private-key|private-cookie|untrusted secret/);
});

test('a downstream 200 with zero body can coexist with a complete origin response', async () => {
  // Controlled gateway failure: consumes a complete origin body but withholds it.
  // Reproduces the symptom without pretending to establish the real incident cause.
  const gateway = http.createServer((_req, downstream) => {
    http.get(base + '/result', upstream => {
      upstream.resume();
      upstream.on('end', () => { downstream.writeHead(200, { 'X-FGX-Trace-Id': trace }); downstream.flushHeaders(); });
    });
  });
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const received = await new Promise<number>((resolve, reject) => {
      http.get(`http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, res => {
        expect(res.statusCode).toBe(200);
        let bytes = 0;
        res.on('data', chunk => { bytes += chunk.length; });
        setTimeout(() => { res.destroy(); resolve(bytes); }, 100);
      }).on('error', reject);
    });
    expect(received).toBe(0);
    expect(logger.info).toHaveBeenCalledWith('Fetch response finished at origin', expect.objectContaining({ writableFinished: true, jsonBytes: Buffer.byteLength(body) }));
    expect(logger.warn).not.toHaveBeenCalled();
  } finally { gateway.closeAllConnections(); await new Promise<void>(resolve => gateway.close(() => resolve())); }
});
