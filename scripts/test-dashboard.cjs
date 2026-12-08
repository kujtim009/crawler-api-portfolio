const {chromium}=require('playwright');
const fs=require('node:fs');
const assert=require('node:assert/strict');
const http=require('node:http');
const emptyRequestStats={totalRequests:0,successfulRequests:0,failedRequests:0,unknownRequests:0,successRate:null,avgLatencyMs:null};
const domains=Array.from({length:55},(_,i)=>({domain:`domain-${String(i).padStart(2,'0')}.example`,requestStats:emptyRequestStats,totalAttempts:0,totalFail:0,successRate:0,avgLatencyMs:0,lastActivity:new Date().toISOString()}));
let failStats=false,failDomains=false,failWorkers=false,desired='paused';
const server=http.createServer((req,res)=>{
  const url=new URL(req.url,'http://localhost');res.setHeader('Content-Type','application/json');
  if(url.pathname==='/'){res.setHeader('Content-Type','text/html');return res.end(fs.readFileSync('src/public/dashboard.html','utf8').replace('%%DASHBOARD_API_KEY%%','fixture'));}
  if(url.pathname==='/curl-import.js'){res.setHeader('Content-Type','application/javascript');return res.end(fs.readFileSync('src/public/curl-import.js'));}
  if(url.pathname==='/api/dashboard/stats'){res.statusCode=failStats?500:200;return res.end(JSON.stringify({requests:{},system:{},cache:{}}));}
  if(url.pathname==='/api/dashboard/domains'){
    res.statusCode=failDomains?500:200;
    const found=domains.filter(d=>d.domain.includes(url.searchParams.get('search')||''));const offset=Number(url.searchParams.get('offset')||0);
    return res.end(JSON.stringify({total:found.length,domains:found.slice(offset,offset+50)}));
  }
  if(url.pathname==='/api/dashboard/workers/pilot'&&req.method==='PUT'){
    let body='';req.on('data',b=>body+=b);req.on('end',()=>{desired=JSON.parse(body).desired;res.end('{}');});return;
  }
  if(url.pathname==='/api/dashboard/workers'){
    if(failWorkers){res.statusCode=503;return res.end('{}');}
    const worker=(id,hostname,extra={})=>({id,hostname,version:'fixture-build-1',capacity:1,desired:'running',heartbeat:new Date().toISOString(),online:true,metrics:{cpuPct:1,rssMB:108,platform:'win32'},...extra});
    return res.end(JSON.stringify({enabled:true,cluster:'test',workers:[worker('pilot','coordinator-a',{desired}),worker('local-2','coordinator-a'),worker('local-3','coordinator-a'),worker('worker-b','container-b',{metrics:{platform:'linux',active:'job-1',rssMB:150,cpuPct:22}}),worker('worker-c','container-c',{online:false,heartbeat:new Date(Date.now()-120000).toISOString(),metrics:{platform:'linux'}})],jobs:[{state:'queued',count:2}],recent:[{id:'job-1',domain:'example.org',state:'running',worker_id:'worker-b',created_at:new Date().toISOString()},{id:'job-2',domain:'failed.example',state:'completed',error_code:'TIMEOUT',worker_id:'worker-c',created_at:new Date().toISOString()}]}));
  }
  res.end(JSON.stringify({logs:[],count:0,items:[]}));
});
async function main(){
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const browser=await chromium.launch({headless:true});const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
  try{
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.locator('[data-tab="domains"]').click();await page.waitForFunction(()=>document.querySelectorAll('.domain-card[data-domain]').length===50);
    await page.locator('#domainNext').click();await page.waitForFunction(()=>document.querySelectorAll('.domain-card[data-domain]').length===5);
    assert.equal(await page.locator('#domainPage').innerText(),'51–55 of 55');
    await page.locator('#domainSearchInput').fill('domain-54');await page.waitForFunction(()=>document.querySelector('#domainCount').textContent==='1 domains');
    assert.equal(await page.locator('.domain-card[data-domain]').count(),1);
    failDomains=true;await page.evaluate(()=>loadDomains());assert.match(await page.locator('#domainError').innerText(),/HTTP 500/);
    assert.equal(await page.locator('.domain-card[data-domain]').count(),0);
    failDomains=false;failStats=true;await page.evaluate(()=>loadAll());assert.match(await page.locator('#statusBadge').innerText(),/Offline/);
    failStats=false;await page.evaluate(()=>loadAll());assert.match(await page.locator('#statusBadge').innerText(),/Online/);
    assert.equal(await page.locator('#statusBadge').evaluate(e=>e.style.color),'');
    await page.locator('[data-tab="workers"]').click();await page.getByRole('button',{name:'Resume pilot',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('[data-worker-row="pilot"]').textContent.includes('Ready'));assert.equal(desired,'running');
    assert.equal(await page.locator('.fleet-host').count(),3);
    assert.equal(await page.locator('.fleet-host').first().locator('.fleet-row').count(),3);
    assert.match(await page.locator('#workerSummary').innerText(),/5 worker processes across 3 reported hosts/);
    assert.match(await page.locator('#workerJobs').innerText(),/Failed/);
    await page.locator('#workerFilter').selectOption('attention');assert.equal(await page.locator('.fleet-row').count(),1);
    assert.match(await page.locator('.fleet-row').innerText(),/worker-c/);
    await page.locator('#workerFilter').selectOption('busy');assert.equal(await page.locator('.fleet-row').count(),1);
    await page.locator('#workerFilter').selectOption('all');await page.locator('#workerSearch').fill('coordinator');assert.equal(await page.locator('.fleet-row').count(),3);
    await page.locator('#workerSearch').fill('absent');assert.match(await page.locator('#workerCards').innerText(),/No matching/);
    await page.locator('#workerSearch').fill('');
    failWorkers=true;await page.evaluate(()=>loadWorkers());assert.match(await page.locator('#workerError').innerText(),/last successful snapshot/);
    assert.equal(await page.locator('#workerCards button:enabled').count(),0);
    failWorkers=false;await page.evaluate(()=>loadWorkers());assert.equal(await page.locator('#workerError').innerText(),'');
    const shot=process.env.UI_SCREENSHOT_DIR;
    if(shot){fs.mkdirSync(shot,{recursive:true});await page.setViewportSize({width:1440,height:1120});await page.screenshot({path:require('node:path').join(shot,'workers-desktop.png'),fullPage:true});}
    await page.setViewportSize({width:390,height:844});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,'Mobile page must not overflow');
    if(shot)await page.screenshot({path:require('node:path').join(shot,'workers-mobile.png'),fullPage:true});
    await page.evaluate(()=>{window.previewEscaped=false;document.querySelector('#tryResultIframe').srcdoc='<script>parent.previewEscaped=true</'+'script><p>Preview content</p>';});
    await page.waitForTimeout(200);assert.equal(await page.evaluate(()=>window.previewEscaped),false);
    assert.deepEqual(errors,[]);console.log('PASS: domains, worker host grouping, controls, filters, stale-state recovery, failure outcomes, mobile layout, sandboxed preview');
  }finally{await browser.close();await new Promise(r=>server.close(r));}
}
main().catch(e=>{console.error(e);server.close();process.exitCode=1;});
