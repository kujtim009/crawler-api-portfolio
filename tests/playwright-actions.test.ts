import { chromium, Browser, Page } from 'playwright';
import { createServer, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { executePlaywrightActions } from '../src/services/playwright-actions';

let browser: Browser, page: Page, server: Server, url: string;
let submitted: string[] = [];
beforeAll(async () => {
  server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/results' && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      submitted.push(Buffer.concat(chunks).toString('utf8'));
      res.end('<p class="record">Fixture business 123</p><a href="/page2">Next</a>');
    } else if (req.url === '/page2') res.end('<p class="record">Fixture business 456</p>');
    else res.end('<form method="post" action="/results"><input id="q" name="q"><select id="type" name="type"><option value="a">A</option><option value="b">B</option></select><button>Search</button></form><div id="edit" contenteditable="true"></div>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ headless: true });
}, 30000);
beforeEach(async () => { page = await browser.newPage(); await page.goto(url); submitted = []; });
afterEach(async () => { await page?.close(); });
afterAll(async () => { await browser?.close(); await new Promise<void>(resolve => server?.close(() => resolve())); });

test('native actions submit exactly once, capture records and navigate to distinct page 2', async () => {
  const result = await executePlaywrightActions(page, { url, actions: [
    { type: 'fill', selector: '#q', value: 'aa' },
    { type: 'fill', selector: '#q', value: 'b', clear: false },
    { type: 'select', selector: '#type', value: 'b' },
    { type: 'press_key', selector: '#q', key: 'End' },
    { type: 'scroll', selector: 'button' },
    { type: 'scroll', direction: 'down', amount_px: 10 },
    { type: 'evaluate', script: 'document.querySelector("#q").value' },
    { type: 'wait', duration_ms: 1 },
    { type: 'click', selector: 'button' },
    { type: 'wait_for_navigation', timeout_ms: 1000 },
    { type: 'wait_for_selector', selector: '.record' },
  ] });
  expect(result.failed).toBe(0);
  expect(result.completed).toBe(11);
  expect(result.steps[6].return_value).toBe('aab');
  expect(submitted).toEqual(['q=aab&type=b']);
  expect(await page.locator('.record').textContent()).toBe('Fixture business 123');
  const next = await executePlaywrightActions(page, { url, actions: [{ type: 'click', selector: 'a' }, { type: 'wait_for_selector', selector: '.record' }] });
  expect(next.failed).toBe(0);
  expect(await page.locator('.record').textContent()).toBe('Fixture business 456');
  expect(submitted).toEqual(['q=aab&type=b']);
});

test.each([true, false])('strict=%s retains failure and controls subsequent execution', async strict => {
  const result = await executePlaywrightActions(page, { url, actions_strict: strict, actions: [
    { type: 'click', selector: '#missing', timeout_ms: 100 }, { type: 'evaluate', script: '42' },
  ] });
  expect(result.failed).toBe(1);
  expect(result.completed).toBe(strict ? 0 : 1);
  expect(result.steps[0].error).toContain('#missing');
});

test('deadline stops later side effects even in non-strict mode', async () => {
  const result = await executePlaywrightActions(page, { url, actions_strict: false, deadlineAt: Date.now() + 100,
    actions: [{ type: 'wait', duration_ms: 500 }, { type: 'click', selector: 'button' }] });
  expect(result.failed).toBe(1);
  expect(result.steps).toHaveLength(1);
  expect(submitted).toHaveLength(0);
});

test('contenteditable fill and hidden optional click preserve semantics', async () => {
  const result = await executePlaywrightActions(page, { url, actions: [
    { type: 'fill', selector: '#edit', value: 'hello' },
    { type: 'click', selector: '#missing', ignore_if_not_visible: true, timeout_ms: 100 },
    { type: 'wait_for_selector', selector: '#missing', state: 'hidden' },
  ] });
  expect(result.failed).toBe(0);
  expect(await page.locator('#edit').textContent()).toBe('hello');
});
