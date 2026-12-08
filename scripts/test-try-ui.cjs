// Real dashboard UI with a loopback API stub; no crawler jobs or credentials.
const http = require('node:http');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { chromium } = require('playwright');
const audit = process.argv.includes('--audit');
const posted = [], results = [];
let responseMode = 'json';
let reply = { status_code: 200, html: '<p>Fixture record</p>' };
const server = http.createServer((req, res) => {
  if (req.url === '/curl-import.js') { res.setHeader('Content-Type','application/javascript'); res.end(fs.readFileSync('src/public/curl-import.js')); } else if (req.url === '/dashboard') {
    res.setHeader('Content-Type', 'text/html');
    res.end(fs.readFileSync('src/public/dashboard.html', 'utf8').replace('%%DASHBOARD_API_KEY%%', 'fixture-key'));
  } else if (req.url === '/v1/fetch/html') {
    let text = ''; req.on('data', chunk => text += chunk);
    req.on('end', () => { posted.push(JSON.parse(text)); res.setHeader('Content-Type', 'application/json'); if (responseMode === 'stall') { res.flushHeaders(); res.write('{'); }
      else if (responseMode === 'invalid') res.end('{broken');
      else if (responseMode === 'disconnect') res.destroy();
      else res.end(JSON.stringify(reply)); });
  } else { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ logs: [], requests: {}, system: {}, cache: {} })); }
});
function check(name, pass) { results.push({ name, pass }); if (!audit) assert(pass, name); }
(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: {width: 1280, height: 1800} });
  const pageErrors = []; page.on('pageerror', e => pageErrors.push(e.message));
  const reset = async () => { await page.goto(`http://127.0.0.1:${server.address().port}/dashboard`); await page.locator('[data-tab="try"]').click(); };
  const drag = async (source, target, bottom = false) => {
    await source.scrollIntoViewIfNeeded();
    const a = await source.boundingBox(); const b = await target.boundingBox();
    await page.mouse.move(a.x+a.width/2, a.y+a.height/2); await page.mouse.down();
    await page.mouse.move(b.x+30, bottom ? b.y+b.height-5 : b.y+5, {steps:12});
    check('drag has a visible moving preview', await page.locator('.action-drag-preview').count() === 1);
    await page.mouse.up();
  };
  const send = async () => { await page.locator('#tryBtn').click(); await page.waitForFunction(() => !document.getElementById('tryBtn').disabled); };
  const payload = { url: 'https://example.test/search', method: 'GET', strategy: 'playwright_chromium_res_proxy', session_id: 'fixture-session',
    headers: { 'X-Fixture': 'retained' }, render: { mode: 'always', max_wait_ms: 45000 }, budgets: { max_total_latency_ms: 90000, max_cost_tier: 'high' } };
  try {
    await reset();
    await page.locator('#actionsToggleBtn').click(); await page.locator('#jsonPreviewToggle').click(); await page.locator('#jsonEditMode').check();
    await page.locator('#jsonEditorArea').fill(JSON.stringify(payload)); await send();
    check('JSON edit mode submits the exact edited request', JSON.stringify(posted.at(-1)) === JSON.stringify(payload));
    const beforeInvalid = posted.length;
    await page.locator('#jsonEditorArea').fill('{broken'); await send();
    check('invalid JSON is rejected without submitting the form instead', posted.length === beforeInvalid && /JSON/i.test(await page.locator('#tryResultJsonPre').textContent()));
    await reset();
    await page.selectOption('#tryMethod', 'POST'); await page.selectOption('#tryStrategy', 'http_fetch');
    const rebuilt = await page.evaluate(p => { applyJsonToForm(p); return buildFullRequestBody(); }, payload);
    check('Apply to Form updates method and strategy and preserves advanced fields', (rebuilt.method || 'GET') === 'GET' && rebuilt.strategy === payload.strategy && rebuilt.session_id === payload.session_id && rebuilt.headers?.['X-Fixture'] === 'retained' && rebuilt.budgets.max_total_latency_ms === 90000);
    const cleared = await page.evaluate(() => { applyJsonToForm({ url: 'https://example.test/' }); return buildFullRequestBody(); });
    check('new imports clear stale strategy and method', !cleared.strategy && (!cleared.method || cleared.method === 'GET'));
    const forcedNames = await page.locator('#tryStrategy option').evaluateAll(options =>
      options.map(option => option.value).filter(Boolean));
    await page.locator('#tryUrl').fill('https://example.test/records');
    for (const name of forcedNames) {
      await page.selectOption('#tryStrategy', name);
      await send();
      assert.equal(posted.at(-1)?.strategy, name);
    }
    check('every strategy selected in the form reaches the fetch endpoint unchanged', forcedNames.length > 0);
    const fill = await page.evaluate(() => { applyJsonToForm({ url: 'https://example.test/', actions: [{ type: 'fill', selector: '#q', value: '' }] }); return buildFullRequestBody().actions[0]; });
    check('empty fill values are preserved for clearing fields', fill.value === '');
    await reset();
    await send();
    reply = { error: { code: 'INVALID_REQUEST', message: '<input id="unexpected-markup" value="not markup">' } };
    await send();
    check('API error text cannot inject dashboard markup', await page.locator('#unexpected-markup').count() === 0);
    check('failed requests clear the previous rendered document', !(await page.locator('#tryResultIframe').getAttribute('srcdoc')));
    await reset();
    const beforeBlank = posted.length;
    await page.locator('#tryUrl').fill(''); await send();
    check('blank URL shows a useful error without a request', posted.length === beforeBlank && /Request not sent/.test(await page.locator('#tryResultJsonPre').textContent()));
    await page.locator('#tryUrl').fill('https://example.test/');
    responseMode = 'invalid'; await send();
    check('invalid response JSON reports a readable error', /invalid JSON/.test(await page.locator('#tryResultJsonPre').textContent()));
    responseMode = 'disconnect'; await send();
    check('network failure releases the Fetch button', /Error:/.test(await page.locator('#tryResultJsonPre').textContent()));
    await page.evaluate(() => {
      const original = window.setTimeout;
      window.setTimeout = (fn, ms, ...args) => original(fn, ms >= 180000 ? 100 : ms, ...args);
    });
    responseMode = 'stall'; await send();
    check('timeout covers a stalled response body and releases Fetch', /Timed out waiting for the complete response/.test(await page.locator('#tryResultJsonPre').textContent()));
    responseMode = 'json'; reply = {status_code: 200, html: '<p>Recovered record</p>'}; await send();
    check('a new fetch succeeds after timeout and network errors', (await page.locator('#tryResultIframe').getAttribute('srcdoc')).includes('Recovered record'));
    const extras = await page.evaluate(() => {
      applyJsonToForm({url: 'https://example.test/', actions: [{type: 'fill', selector: '#q', value: '  a  ', delay_ms: 90}]});
      return buildFullRequestBody().actions[0];
    });
    check('form retains action whitespace and advanced action settings', extras.value === '  a  ' && extras.delay_ms === 90);
    await reset();
    await page.locator('#actionsToggleBtn').click(); await page.locator('#jsonPreviewToggle').click(); await page.locator('#jsonEditMode').check();
    await page.locator('#jsonEditorArea').fill(JSON.stringify(payload));
    await page.locator('#tryUrl').fill('https://example.test/old-form');
    check('editing form controls does not overwrite the JSON draft', JSON.parse(await page.locator('#jsonEditorArea').inputValue()).url === payload.url);
    await page.locator('#jsonEditMode').uncheck(); await send();
    check('switching to form applies the JSON draft', posted.at(-1).url === payload.url && posted.at(-1).session_id === payload.session_id);
    await reset();
    const ordered = [{type:'fill',selector:'#q',value:'test',delay_ms:90},{type:'click',selector:'#search'},{type:'wait',duration_ms:100}];
    await page.evaluate(actions => applyJsonToForm({url:'https://example.test/',actions}), ordered);
    await page.locator('#jsonPreviewToggle').click();
    await drag(page.locator('#action-row-2 .action-drag-handle'), page.locator('#action-row-0'));
    const reordered = await page.evaluate(() => collectActions());
    check('dragging last action to first preserves values and advanced settings', isDeepStrictEqual(reordered, [ordered[2], ordered[0], ordered[1]]));
    check('step numbers and generated JSON reflect the drag order', JSON.stringify(await page.locator('.action-step-num').allTextContents()) === '["1","2","3"]' && JSON.stringify(JSON.parse(await page.locator('#jsonPreviewBox').textContent()).actions) === JSON.stringify(reordered));
    await send();
    check('Fetch submits the drag order', JSON.stringify(posted.at(-1).actions) === JSON.stringify(reordered));
    const lastBox = await page.locator('#action-row-1').boundingBox();
    await drag(page.locator('#action-row-2 .action-drag-handle'), page.locator('#action-row-1'), true);
    check('dragging first action to last restores the original order', isDeepStrictEqual(await page.evaluate(() => collectActions()), ordered));
    const gripBox = await page.locator('#action-row-2 .action-drag-handle').boundingBox();
    const topBox = await page.locator('#action-row-0').boundingBox();
    await page.mouse.move(gripBox.x+10, gripBox.y+10); await page.mouse.down();
    await page.mouse.move(topBox.x+30,topBox.y+5,{steps:8}); await page.keyboard.press('Escape'); await page.mouse.up();
    check('Escape restores the original order and removes drag preview', isDeepStrictEqual(await page.evaluate(() => collectActions()), ordered) && await page.locator('.action-drag-preview').count() === 0);
    await page.locator('#action-row-1 .move-up').click();
    check('keyboard-accessible move controls reorder without clearing fields', isDeepStrictEqual(await page.evaluate(() => collectActions()), [ordered[1],ordered[0],ordered[2]]));
    check('boundary movement buttons are disabled', await page.locator('.action-row').first().locator('.move-up').isDisabled() && await page.locator('.action-row').last().locator('.move-down').isDisabled());
    await page.locator('#jsonEditMode').check();
    check('JSON mode prevents invisible form-only reorder', await page.locator('.action-drag-handle').first().isDisabled());
    await page.locator('#jsonEditMode').uncheck();
    await page.locator('.action-remove-btn').first().click();
    check('removing a reordered row renumbers remaining steps', JSON.stringify(await page.locator('.action-step-num').allTextContents()) === '["1","2"]');
    await reset();
    await page.locator('#curlImportPanel summary').click();
    const curl = "curl 'https://example.test/search?q=a%20b&q=c' -H 'X-Fixture: retained' -H 'Content-Type: application/json' --data-raw '{\"query\":\"hello\"}'";
    await page.locator('#curlImportText').fill(curl);
    const beforeImport = posted.length;
    await page.locator('#curlImportBtn').click();
    check('cURL import prepares without sending', posted.length === beforeImport);
    await send();
    check('cURL POST headers body and query reach Fetch intact', posted.at(-1).method === 'POST' && posted.at(-1).body === '{"query":"hello"}' && posted.at(-1).headers['X-Fixture'] === 'retained' && posted.at(-1).url.endsWith('?q=a%20b&q=c'));
    const draft = await page.locator('#jsonEditorArea').inputValue();
    await page.locator('#curlImportText').fill("curl 'https://example.test/' --upload-file @secret");
    await page.locator('#curlImportBtn').click();
    check('unsupported cURL leaves existing request intact', await page.locator('#jsonEditorArea').inputValue() === draft && (await page.locator('#curlImportStatus').textContent()).startsWith('Not imported:'));
    await reset();
    await page.evaluate(() => applyJsonToForm({url:'https://example.com/search',actions:[{type:'fill',selector:'#search',value:'Example company'},{type:'click',selector:'button[type=submit]'}]}));
    for (const width of [1440, 390]) {
      await page.setViewportSize({width,height:1100});
      check('Try It fits viewport '+width, await page.evaluate(() => document.getElementById('tab-try').scrollWidth <= document.getElementById('tab-try').clientWidth + 1));
      if (process.env.TRY_UI_SCREENSHOTS) await page.screenshot({path:process.env.TRY_UI_SCREENSHOTS+'/try-it-'+width+'.png',fullPage:true,animations:'disabled'});
    }
    check('dashboard runs without uncaught JavaScript errors', pageErrors.length === 0);
  } finally { await browser.close(); server.closeAllConnections(); await new Promise(r => server.close(r)); console.log(JSON.stringify(results, null, 2)); }
})().catch(e => { console.error(e.message); process.exitCode = 1; });
