const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {chromium}=require('playwright');
(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
 const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',route=>route.abort());
 const html=fs.readFileSync(path.join(__dirname,'../src/public/dashboard.html'),'utf8').replace(/  \/\/ Start[\s\S]*?<\/script>/,'</script>');
 await page.setContent(html);await page.addStyleTag({content:'* {animation:none !important;transition:none !important}'});
 await page.evaluate(()=>{
  window.domainFixture={domain:'reports.example',totalAttempts:99,totalSuccess:67,totalFail:32,successRate:68,avgLatencyMs:16508,lastActivity:new Date().toISOString(),strategies:[],recentLogs:[],requestStats:{totalRequests:283,successfulRequests:200,failedRequests:83,unknownRequests:0,successRate:70.7,avgLatencyMs:12000}};
  window.zeroFixture={...domainFixture,domain:'learning-only.example',requestStats:{totalRequests:0,successfulRequests:0,failedRequests:0,unknownRequests:0,successRate:null,avgLatencyMs:null}};
  window.fetch=async url=>({ok:true,json:async()=>String(url).includes('/domains?')?{domains:[domainFixture,zeroFixture],total:2}:domainFixture});
  loadStats=async()=>{};loadRecentLogs=async()=>{};
  document.querySelectorAll('.tab-content').forEach(el=>el.classList.toggle('active',el.id==='tab-domains'));
  document.querySelectorAll('.tab').forEach(el=>el.classList.toggle('active',el.dataset.tab==='domains'));
 });
 await page.evaluate(()=>loadDomains());
 const card=page.locator('.domain-card').first();
 for(const [key,value] of [['total','283'],['success','200'],['failed','83'],['rate','70.7%']])assert.equal(await card.locator(`[data-metric="${key}"]`).innerText(),value);
 assert.match(await card.locator('.domain-card-learning').innerText(),/Learning attempts: 99/);
 assert.equal(await page.locator('.domain-card').nth(1).locator('[data-metric="rate"]').innerText(),'N/A');
 for(const width of [1440,1024,390]){
  await page.setViewportSize({width,height:1000});
  await page.screenshot({path:path.join(os.tmpdir(),`crawler-domain-counts-cards-${width}.png`),fullPage:true});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,`Card overflow at ${width}px`);
 }
 await card.click();
 for(const [key,value] of [['total','283'],['success','200'],['failed','83'],['rate','70.7%']])assert.equal(await page.locator(`#domainDetailStats [data-metric="${key}"]`).innerText(),value);
 assert.equal(await page.locator('#domainLearningCount').innerText(),'99 learned attempts');
 await page.evaluate(async()=>{Object.assign(domainFixture.requestStats,{totalRequests:284,successfulRequests:201,successRate:70.8});await loadAll()});
 assert.equal(await page.locator('#domainDetailStats [data-metric="total"]').innerText(),'284');
 assert.equal(await page.locator('#domainDetailStats [data-metric="success"]').innerText(),'201');
 assert.equal(await page.locator('#domainDetailStats [data-metric="rate"]').innerText(),'70.8%');
 assert.equal(await page.locator('#domainLearningCount').innerText(),'99 learned attempts');
 for(const width of [1440,390]){
  await page.setViewportSize({width,height:1000});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  await page.screenshot({path:path.join(os.tmpdir(),`crawler-domain-counts-detail-${width}.png`),fullPage:true});
 }
 await page.locator('#domainBackBtn').click();await page.evaluate(()=>loadAll());
 assert.equal(await card.locator('[data-metric="total"]').innerText(),'284');
 assert.deepEqual(errors,[]);console.log('PASS: real request metrics separated from learning, no-log N/A, card/detail parity, unchanged learning while requests increase, auto-refresh and responsive layout.');
 }finally{await browser.close()}
})().catch(e=>{console.error(e.message);process.exitCode=1});
