import fs from 'fs';
import vm from 'vm';

const html = fs.readFileSync('src/public/dashboard.html', 'utf8');
const start = html.indexOf('  function describeTryExecution(');
const end = html.indexOf('  function updateJsonPreview()', start);
const context = vm.createContext({});
vm.runInContext(html.slice(start, end), context);

test('Try It distinguishes automatic safe reads, forced strategies and action execution', () => {
  expect(context.describeTryExecution({})).toContain('can fall back');
  expect(context.describeTryExecution({ strategy: 'playwright_chromium', render: { max_wait_ms: 30000 } }))
    .toContain('Forced strategy playwright_chromium: automatic fallback is disabled. Browser limit: 30s');
  expect(context.describeTryExecution({ actions: [{ type: 'click' }] })).toContain('are not replayed');
  expect(context.describeTryExecution({ method: 'POST' })).toContain('are not replayed');
  expect(context.describeTryExecution({ method: 'HEAD' })).toContain('can fall back');
});

test('non-JSON errors retain correlation evidence without claiming a browser never launched', () => {
  const message = context.describeNonJsonResponse(502, 'text/html', null, 'fixture-ray');
  expect(message).toContain('HTTP 502');
  expect(message).toContain('No crawler trace header was received');
  expect(message).toContain('Gateway reference: fixture-ray');
  expect(message).toContain('does not show whether the browser opened');
  expect(context.describeNonJsonResponse(504, '', 'fixture-trace', null)).toContain('Crawler trace: fixture-trace');
});
