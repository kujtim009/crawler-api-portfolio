import express from 'express';
import { validateFetchRequest } from '../src/middleware/request-validator';

// Helper to test middleware
function testMiddleware(body: any): Promise<{ statusCode: number; body: any }> {
  return new Promise((resolve) => {
    const req = { body } as express.Request;
    const res = {
      status(code: number) {
        return {
          json(data: any) {
            resolve({ statusCode: code, body: data });
          },
        };
      },
    } as any;
    const next = () => resolve({ statusCode: 200, body: null });

    validateFetchRequest(req, res, next);
  });
}

describe('Request Validator', () => {
  it.each([true, false])('discards the retired robots option (%s) while preserving other policy settings', async value => {
    const body = { url: 'https://example.com', policy: { respect_robots: value, max_redirects: 3, require_owner_permission_on_challenge: true } };
    expect((await testMiddleware(body)).statusCode).toBe(200);
    expect(body.policy).toEqual({ max_redirects: 3, require_owner_permission_on_challenge: true });
  });
  it('should pass valid request', async () => {
    const result = await testMiddleware({ url: 'https://example.com' });
    expect(result.statusCode).toBe(200);
  });

  it('should reject missing URL', async () => {
    const result = await testMiddleware({});
    expect(result.statusCode).toBe(400);
    expect(result.body.error.code).toBe('INVALID_REQUEST');
  });

  it('should reject non-string URL', async () => {
    const result = await testMiddleware({ url: 123 });
    expect(result.statusCode).toBe(400);
  });

  it('should accept valid POST method', async () => {
    const result = await testMiddleware({ url: 'https://example.com', method: 'POST' });
    expect(result.statusCode).toBe(200);
  });

  it('should reject invalid method', async () => {
    const result = await testMiddleware({ url: 'https://example.com', method: 'TRACE' });
    expect(result.statusCode).toBe(400);
  });

  it('should accept valid render mode', async () => {
    const result = await testMiddleware({ url: 'https://example.com', render: { mode: 'auto' } });
    expect(result.statusCode).toBe(200);
  });

  it('should reject invalid render mode', async () => {
    const result = await testMiddleware({ url: 'https://example.com', render: { mode: 'invalid' } });
    expect(result.statusCode).toBe(400);
  });

  it('should reject out-of-range max_wait_ms', async () => {
    const result = await testMiddleware({ url: 'https://example.com', render: { mode: 'auto', max_wait_ms: 100 } });
    expect(result.statusCode).toBe(400);
  });

  it('should reject invalid cost tier', async () => {
    const result = await testMiddleware({ url: 'https://example.com', budgets: { max_cost_tier: 'ultra' } });
    expect(result.statusCode).toBe(400);
  });

  it('should reject unavailable forced strategies', async () => {
    const result = await testMiddleware({ url: 'https://example.com', strategy: 'http_fetch_res_proxy' });
    expect(result.statusCode).toBe(400);
    expect(result.body.error.code).toBe('INVALID_REQUEST');
  });

  it.each([
    'http_fetch',
    'http_fetch_dc_proxy',
    'render_fetch',
    'render_fetch_dc_proxy',
    'render_fetch_res_proxy',
    'headful_render',
    'headful_render_res_proxy',
    'scrapling_render_res_proxy',
    'scrapling_headful_res_proxy',
    'playwright_chromium',
    'playwright_chromium_dc_proxy',
    'playwright_chromium_res_proxy',
    'playwright_firefox',
    'playwright_firefox_res_proxy',
  ])('accepts the documented strategy %s', async strategy => {
    const result = await testMiddleware({ url: 'https://example.com', strategy });
    expect(result.statusCode).toBe(200);
  });

  it('should reject out-of-range max_redirects', async () => {
    const result = await testMiddleware({ url: 'https://example.com', policy: { max_redirects: 50 } });
    expect(result.statusCode).toBe(400);
  });
});

describe('read-only search replay contract', () => {
  const request = { url: 'https://example.com', actions: [{ type: 'click', selector: '#search' }], actions_replay_safe: true, render: { mode: 'always', wait_for_selector: '.record' } };
  it('accepts an explicitly repeatable fresh search with a result gate', async () => {
    expect((await testMiddleware(request)).statusCode).toBe(200);
  });
  it.each([{ session_id: 'pagination' }, { method: 'POST' }, { body: 'x' }, { actions_strict: false }, { actions: [] }, { render: { mode: 'always' } }, { actions_replay_safe: 'true' }])('rejects unsafe/invalid opt-in %j', async override => {
    expect((await testMiddleware({ ...request, ...override })).statusCode).toBe(400);
  });
});
