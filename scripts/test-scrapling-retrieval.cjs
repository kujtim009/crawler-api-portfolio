const http = require('node:http');
const assert = require('node:assert/strict');
const validator = require('../src/services/url-validator');
const { scraplingFetch } = require('../src/strategies/scrapling-fetch');

// A subprocess isolates this fixture-only DNS stub from the API and other tests.
async function main() {
  const origin = 'http://catalog.test';
  const submissions = [];
  const authorizations = [];
  let upstream;
  let proxyUrl;

  try {
    validator.validateUrl = async raw => {
      const parsed = new URL(raw);
      if (parsed.origin !== origin) throw new Error('Outside the local fixture');
      return { parsed, hostname: parsed.hostname, pinnedIp: '192.0.2.8' };
    };
    upstream = http.createServer(async (req, res) => {
      const path = new URL(req.url);
      if (path.hostname !== '192.0.2.8' || req.headers.host !== 'catalog.test') {
        res.writeHead(400).end();
        return;
      }
      authorizations.push(req.headers['proxy-authorization']);
      res.setHeader('content-type', 'text/html');
      if (path.pathname === '/search') {
        res.setHeader('set-cookie', 'demo_session=local; Path=/');
        res.end('<form action="/results" method="post"><input name="q"><button>Search</button></form>');
      } else if (path.pathname === '/results' && req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        submissions.push(Buffer.concat(chunks).toString('utf8'));
        res.end('<article>Record 101</article><a rel="next" href="/next">Next</a>');
      } else if (path.pathname === '/next' && req.headers.cookie?.includes('demo_session=local')) {
        res.end('<article></article><script>fetch("/records").then(r=>r.json()).then(r=>{' +
          'const el=document.querySelector("article");el.dataset.key=r.id;el.textContent=r.name;})</script>');
      } else if (path.pathname === '/records') {
        const json = JSON.stringify({ id: 202, name: 'Record 202' });
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) }).end(json);
      } else if (path.pathname === '/verify') {
        res.writeHead(403).end('<title>Access denied</title><button>Continue</button>');
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    proxyUrl = 'http://demo:fixture@127.0.0.1:' + upstream.address().port;
    for (const headful of [false, true]) {
      submissions.length = 0;
      const result = await scraplingFetch({
        url: origin + '/search', budgets: { max_total_latency_ms: 45000 },
        render: { mode: 'always', headful, max_wait_ms: 45000, wait_for_selector: 'article[data-key="202"]', capture_network: true },
        actions: [
          { type: 'fill', selector: 'input[name=q]', value: 'fixture value' },
          { type: 'click', selector: 'button' },
          { type: 'click', selector: 'a[rel=next]' },
        ],
      }, { proxyUrl });
      assert.equal(result.error, undefined);
      assert.equal(result.success, true);
      assert.equal(result.statusCode, 200);
      assert.equal(result.finalUrl, origin + '/next');
      assert.ok(result.body?.toString().includes('Record 202'));
      assert.ok(!result.body?.toString().includes('Record 101'));
      assert.ok(result.cookies?.some(c => c.name === 'demo_session'));
      assert.equal(result.actionResults?.completed, 3);
      assert.ok(result.networkCaptures?.some(entry => entry.url === origin + '/records' && JSON.parse(entry.body).id === 202));
      assert.deepEqual(submissions, ['q=fixture+value']);
      assert.deepEqual(new Set(authorizations), new Set(['Basic ' + Buffer.from('demo:fixture').toString('base64')]));
    }
    {
      const result = await scraplingFetch({ url: origin + '/verify',
        actions: [{ type: 'click', selector: 'button' }], budgets: { max_total_latency_ms: 45000 } }, { proxyUrl });
      assert.equal(result.error, undefined);
      assert.equal(result.success, false);
      assert.equal(result.statusCode, 403);
      assert.equal(result.actionResults, undefined);
    }
  } finally {
    if (upstream?.listening) {
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
