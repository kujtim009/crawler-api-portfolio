// Verify executable examples and UI behavior without target-site requests or credentials.
const fs=require('node:fs'),http=require('node:http'),assert=require('node:assert/strict');
const {chromium}=require('playwright');
require('ts-node/register/transpile-only');
const {validateFetchRequest}=require('../src/middleware/request-validator');
const {strategyNames}=require('../src/types');
const docs=fs.readFileSync('src/public/docs.html','utf8');
const errors=[];
const server=http.createServer((req,res)=>{
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
  res.setHeader('Content-Type','text/html');res.end(docs);
});
async function main(){
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const browser=await chromium.launch({headless:true,channel:process.env.DOCS_BROWSER_CHANNEL||undefined});
  const context=await browser.newContext({permissions:['clipboard-read','clipboard-write']});
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
  try{
    const base=process.env.DOCS_TEST_URL||`http://127.0.0.1:${server.address().port}`;
    await page.goto(base);await page.setViewportSize({width:1440,height:1000});
    const ids=await page.locator('[id]').evaluateAll(es=>es.map(e=>e.id));assert.equal(new Set(ids).size,ids.length);
    for(const href of await page.locator('a[href^="#"]').evaluateAll(es=>es.map(e=>e.getAttribute('href'))))assert(ids.includes(href.slice(1)),`Missing ${href}`);
    let examples=0;
    for(const value of await page.locator('code[data-language="json"]').allTextContents()){
      const body=JSON.parse(value);if(!body.url)continue;let accepted=false;
      validateFetchRequest({body},{status(code){throw new Error(`Example validation failed: ${code}`)}},()=>accepted=true);
      assert(accepted);examples++;
    }
    assert(examples>=4);
    const types=fs.readFileSync('src/types/index.ts','utf8');
    const strategyTable = page.locator('section[data-section="strategies-and-proxies"] tbody tr td:first-child code');
    assert.deepEqual((await strategyTable.allTextContents()).sort(), [...strategyNames].sort(), 'API reference must list exactly the supported strategies');
    const errorCodes=types.split('export type ErrorCode =')[1].split(';')[0];
    for(const [,code] of errorCodes.matchAll(/'([^']+)'/g))assert(docs.includes(`<code>${code}</code>`),`Undocumented error: ${code}`);
    const dashboard=fs.readFileSync('src/public/dashboard.html','utf8');
    const strategySelector=dashboard.match(/<select id="tryStrategy"[^>]*>([\s\S]*?)<\/select>/)[1];
    const choices=[...strategySelector.matchAll(/<option value="([^"]+)"/g)].map(option=>option[1]);
    assert.deepEqual(choices.sort(),[...strategyNames].sort(),'Try It must list exactly the supported strategies');
    const logSelector = dashboard.match(/<select id="logFilterStrategy"[^>]*>([\s\S]*?)<\/select>/)[1];
    const filters = [...logSelector.matchAll(/<option value="([^"]+)"/g)].map(option => option[1]);
    assert.deepEqual(filters.sort(), [...strategyNames, 'waterfall_timeout', 'waterfall_error'].sort(), 'Logs must filter every selectable strategy');
    await page.locator('.copy').first().click();assert.equal((await page.evaluate(()=>navigator.clipboard.readText())).replace(/\r\n/g,'\n'),await page.locator('pre code').first().textContent());
    const sections=await page.locator('main section').count();assert(sections>1);
    await page.locator('#docs-search').fill('idempotency_key');assert.match(await page.locator('#search-status').innerText(),/matching sections?/);assert(await page.locator('main section:visible').count()<sections);
    await page.locator('#docs-search').fill('does-not-exist-123456');assert(await page.locator('#no-results').isVisible());
    await page.locator('#docs-search').press('Escape');assert.equal(await page.locator('main section:visible').count(),sections);
    await page.goto(base.split('#')[0]+'#docs-fetch-params');await page.waitForURL('**#request-parameters');
    if(process.env.DOCS_SCREENSHOT_DIR){fs.mkdirSync(process.env.DOCS_SCREENSHOT_DIR,{recursive:true});await page.goto(base);await page.screenshot({path:process.env.DOCS_SCREENSHOT_DIR+'/docs-desktop.png'});}
    await page.setViewportSize({width:390,height:844});await page.goto(base);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'Mobile page overflow');
    await page.getByRole('button',{name:'Browse sections'}).click();assert(await page.locator('#docs-nav').isVisible());
    await page.locator('#docs-nav a[href="#request-parameters"]').click();assert.equal(await page.locator('.nav-toggle').getAttribute('aria-expanded'),'false');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'Table overflows mobile viewport');
    if(process.env.DOCS_SCREENSHOT_DIR){await page.goto(base);await page.screenshot({path:process.env.DOCS_SCREENSHOT_DIR+'/docs-mobile.png'});}
    assert.deepEqual(errors,[]);console.log(JSON.stringify({jsonExamples:examples,sections,checks:['links','strategy/error coverage','copy','search','empty state','legacy anchors','mobile navigation','responsive overflow','CSP/page errors']}));
  }finally{await browser.close();server.close();}
}
main().catch(e=>{console.error(e);server.close();process.exitCode=1});
