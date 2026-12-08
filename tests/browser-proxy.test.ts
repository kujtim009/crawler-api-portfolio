import http from 'http';
import { AddressInfo } from 'net';
import { withBrowserProxy } from '../src/services/browser-proxy';
import { browserBackgroundArgs } from '../src/services/browser-background';
const listen=(s:http.Server)=>new Promise<void>(r=>s.listen(0,'127.0.0.1',r));
const close=(s:http.Server)=>new Promise<void>(r=>s.close(()=>r()));

test('background feature flags merge without losing existing browser settings', () => {
 const args = browserBackgroundArgs(['--disable-features=IsolateOrigins', '--disable-features=Translate', '--window-size=1920,1080']);
 const features = args.filter(arg => arg.startsWith('--disable-features='));
 expect(features).toHaveLength(1);
 expect(features[0]).toContain('IsolateOrigins');
 expect(features[0]).toContain('Translate');
 expect(features[0]).toContain('OptimizationGuideModelDownloading');
 expect(args).toContain('--window-size=1920,1080');
});

test.each(['', 'user:pass@'])('background requests never reach upstream proxy with credentials %s', async credentials => {
 const forwarded: string[] = [];
 const upstream = http.createServer((req, res) => {
  forwarded.push(req.url!);
  res.end('Actual fixture records');
 });
 upstream.on('connect', (req, socket) => {
  forwarded.push(req.url!);
  socket.end('HTTP/1.1 200 Connected\r\n\r\n');
 });
 await listen(upstream);
 const result = { success: true, statusCode: 200, body: Buffer.from('Actual fixture records') };
 try {
  await expect(withBrowserProxy(`http://${credentials}127.0.0.1:${(upstream.address() as AddressInfo).port}`, async proxy => {
   const address = new URL(proxy!);
   const get = (url: string) => new Promise<number>((resolve, reject) => {
    const req = http.get({ hostname: address.hostname, port: address.port, path: url }, res => {
     res.resume(); res.on('end', () => resolve(res.statusCode!));
    });
    req.on('error', reject);
   });
   expect(await connectStatus(proxy!, 'OPTIMIZATIONGUIDE-PA.GOOGLEAPIS.COM.:443')).toBe(403);
   expect(await get('http://optimizationguide-pa.googleapis.com/downloads')).toBe(403);
   expect(forwarded).toEqual([]);
   expect(await get('http://example.com/records')).toBe(200);
   expect(await connectStatus(proxy!, 'fixture.example:443')).toBe(200);
   expect(await connectStatus(proxy!, 'optimizationguide-pa.googleapis.com.example.org:443')).toBe(200);
   return result;
  })).resolves.toBe(result);
  expect(forwarded).toHaveLength(3);
 } finally { await close(upstream); }
});
test('browser endpoint contains no credentials and upstream authentication stays in proxy headers',async()=>{
 const upstream=http.createServer((req,res)=>{
  expect(req.headers['proxy-authorization']).toBe('Basic '+Buffer.from('user:p@ss').toString('base64'));
  expect(req.headers.authorization).toBeUndefined();res.writeHead(401,{'WWW-Authenticate':'Basic realm="target"'}).end('challenge');
 });await listen(upstream);
 try{await withBrowserProxy(`http://user:p%40ss@127.0.0.1:${(upstream.address() as AddressInfo).port}`,async proxy=>{
  const u=new URL(proxy!);expect(u.username).toBe('');expect(u.hostname).toBe('127.0.0.1');
  await new Promise<void>((resolve,reject)=>{http.get({hostname:u.hostname,port:u.port,path:'http://target.test/auth'},res=>{expect(res.statusCode).toBe(401);res.resume();res.on('end',resolve);}).on('error',reject);});
 });}finally{await close(upstream);}
});
test('each concurrent browser gets an isolated bridge, and exceptions close it',async()=>{
 let address='';await expect(withBrowserProxy('http://user:pass@localhost:9',async a=>{
  address=a!;await withBrowserProxy('http://user:pass@localhost:9',async b=>{expect(b).not.toBe(a);});throw Error('fixture');
 })).rejects.toThrow('fixture');
 await expect(new Promise((resolve,reject)=>http.get(address,resolve).on('error',reject))).rejects.toThrow();
});
test('a CONNECT permission rejection remains distinguishable from a target 403',async()=>{
 const upstream=http.createServer();
 upstream.on('connect',(_req,socket)=>socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
 await listen(upstream);
 try {await expect(withBrowserProxy(`http://user:pass@127.0.0.1:${(upstream.address() as AddressInfo).port}`,async proxy=>{
   const u=new URL(proxy!);
   await new Promise<void>((resolve,reject)=>{
     const req=http.request({hostname:u.hostname,port:u.port,method:'CONNECT',path:'target.test:443'});
     req.on('connect',(res,socket)=>{expect(res.statusCode).toBe(403);socket.destroy();resolve();});req.on('error',reject);req.end();
   });
 })).rejects.toThrow('Proxy CONNECT failed: 403');}finally{await close(upstream);}
});


test.each([403, 503, 200])('preserves target response %s and challenge evidence despite a separate CONNECT denial', async statusCode => {
 const upstream=http.createServer();
 upstream.on('connect',(_req,socket)=>socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
 await listen(upstream);
 const result={success:false,statusCode,body:Buffer.from('target challenge document'),challengeDetected:true,error:'Required records not found'};
 try {
  await expect(withBrowserProxy(`http://user:pass@127.0.0.1:${(upstream.address() as AddressInfo).port}`,async proxy=>{
   const u=new URL(proxy!);
   await new Promise<void>((resolve,reject)=>{
    const req=http.request({hostname:u.hostname,port:u.port,method:'CONNECT',path:'background.invalid:443'});
    req.on('connect',(_res,socket)=>{socket.destroy();resolve();});req.on('error',reject);req.end();
   });
   return result;
  })).resolves.toBe(result);
 } finally {await close(upstream);}
});


async function connectStatus(proxy: string, authority: string, payload?: string): Promise<number> {
 const u=new URL(proxy);
 return new Promise((resolve,reject)=>{
  const q=http.request({hostname:u.hostname,port:u.port,method:'CONNECT',path:authority});
  q.on('error',reject);
  q.on('connect',(res,socket)=>{if(payload && res.statusCode===200){socket.once('data',()=>{socket.destroy();resolve(res.statusCode!);});socket.write(payload);}else{socket.destroy();resolve(res.statusCode!);}});q.end();
 });
}

test('two rejected tunnels recover without replaying application bytes or changing credentials',async()=>{
 let attempts=0,payloads=0;const auth:string[]=[];const upstream=http.createServer();
 upstream.on('connect',(req,socket)=>{auth.push(String(req.headers['proxy-authorization']));if(++attempts<=2)socket.end('HTTP/1.1 522 Retry\r\n\r\n');else{socket.write('HTTP/1.1 200 Connected\r\n\r\n');socket.once('data',b=>{expect(b.toString()).toBe('search-only-once');payloads++;socket.end('ok');});}});await listen(upstream);
 try{await withBrowserProxy(`http://sticky:secret@127.0.0.1:${(upstream.address() as AddressInfo).port}`,async proxy=>{expect(await connectStatus(proxy!,'target.test:443','search-only-once')).toBe(200);});expect(attempts).toBe(3);expect(payloads).toBe(1);expect(new Set(auth).size).toBe(1);}finally{await close(upstream);}
},10000);

test('background retries cannot consume main destination allowance; total retry cap remains four',async()=>{
 const attempts:Record<string,number>={};const upstream=http.createServer();upstream.on('connect',(req,socket)=>{attempts[req.url!]=(attempts[req.url!]||0)+1;socket.end('HTTP/1.1 522 Retry\r\n\r\n');});await listen(upstream);
 try{await withBrowserProxy(`http://u:p@127.0.0.1:${(upstream.address() as AddressInfo).port}`,async proxy=>{for(const host of ['background.test','target.test','other.test'])expect(await connectStatus(proxy!,host+':443')).toBe(522);});expect(attempts).toEqual({'background.test:443':3,'target.test:443':3,'other.test:443':1});}finally{await close(upstream);}
},15000);

test.each([403,407,429])('does not retry nontransient rejection %s',async status=>{
 let attempts=0;const upstream=http.createServer();upstream.on('connect',(_req,socket)=>{attempts++;socket.end(`HTTP/1.1 ${status} Rejected\r\n\r\n`);});await listen(upstream);
 try{await withBrowserProxy(`http://u:p@127.0.0.1:${(upstream.address() as AddressInfo).port}`,async proxy=>{expect(await connectStatus(proxy!,'target.test:443')).toBe(status);return {statusCode:403,body:Buffer.from('observed document')};});expect(attempts).toBe(1);}finally{await close(upstream);}
});

test.each(['cooldown','deadline','abort'])('stops retries for %s',async mode=>{
 let attempts=0;const controller=new AbortController();const upstream=http.createServer();upstream.on('connect',(_req,socket)=>{attempts++;socket.end('HTTP/1.1 522 Retry\r\n'+(mode==='cooldown'?'Retry-After: 60\r\n':'')+'\r\n');if(mode==='abort')setTimeout(()=>controller.abort(),25);});await listen(upstream);
 try{await withBrowserProxy(`http://u:p@127.0.0.1:${(upstream.address() as AddressInfo).port}`,async proxy=>{try{await connectStatus(proxy!,'target.test:443');}catch(e){if(mode!=='abort')throw e;}await new Promise(r=>setTimeout(r,1100));},{signal:controller.signal,deadlineAt:Date.now()+(mode==='deadline'?100:10000)});expect(attempts).toBe(1);}finally{await close(upstream);}
},5000);


test('connection reset before CONNECT opens is retried, established tunnel closure is not',async()=>{
 let attempts=0;const upstream=http.createServer();upstream.on('connect',(_req,socket)=>{if(++attempts===1)socket.destroy();else socket.end('HTTP/1.1 200 Connected\r\n\r\n');});await listen(upstream);
 try{await withBrowserProxy(`http://u:p@127.0.0.1:${(upstream.address() as AddressInfo).port}`,async proxy=>{expect(await connectStatus(proxy!,'target.test:443')).toBe(200);await new Promise(r=>setTimeout(r,1100));});expect(attempts).toBe(2);}finally{await close(upstream);}
},5000);

// Reproduce the masking bug without contacting a paid provider.
test.each([
 { success: false, statusCode: 200, body: null, error: 'Browser closed before capture' },
 { success: false, statusCode: 0, body: null, actionResults: { steps: [{ success: false }] }, error: 'Action step 0 timed out' },
 { success: false, statusCode: 403, body: Buffer.alloc(0), challengeDetected: true, error: 'Verification unresolved' },
])('preserves failure evidence without captured HTML: $error', async result => {
 const upstream=http.createServer();
 upstream.on('connect',(_req,socket)=>socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
 await listen(upstream);
 try {
  await expect(withBrowserProxy(`http://user:pass@127.0.0.1:${(upstream.address() as AddressInfo).port}`,async proxy=>{
   expect(await connectStatus(proxy!, 'background.invalid:443')).toBe(403);
   return result;
  })).resolves.toBe(result);
  expect(result.success).toBe(false);
 } finally { await close(upstream); }
});
