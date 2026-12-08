import http from 'http';
import { AddressInfo } from 'net';
import { proxySessionEnded, PROXY_SESSION_ENDED } from '../src/services/proxy-rejection';
import { withBrowserProxy } from '../src/services/browser-proxy';
import { httpFetch } from '../src/strategies/http-fetch';
const reason = "Bad gateway. We couldn't find a suitable exit node and the session has ended. Please adjust your filters or start a new session and try again.";
test('terminal classification does not expose arbitrary provider text', () => {
 expect(proxySessionEnded(502, reason)).toBe(true);
 expect(proxySessionEnded(502, 'Bad gateway. The session has failed. Please start a new session and try again.')).toBe(true);
 expect(proxySessionEnded(522, reason)).toBe(false);
 expect(proxySessionEnded(502, 'arbitrary private upstream error')).toBe(false);
});
test.each(['http','browser','browser-complete'])('%s terminal session is not retried or rotated', async kind => {
 let attempts=0;const server=http.createServer();const sockets=new Set<any>();
 server.on('connection',s=>{sockets.add(s);s.once('close',()=>sockets.delete(s));});
 server.on('connect',(_req,s)=>{attempts++;s.end('HTTP/1.1 502 Bad Gateway\r\nX-Error-Message: '+reason+'\r\n\r\n');});
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 const proxy='http://fixture:fixture@127.0.0.1:'+(server.address() as AddressInfo).port;
 try {
  if(kind==='http'){
   const result=await httpFetch({url:'https://target.invalid/',budgets:{max_total_latency_ms:5000}},{proxyUrl: proxy, pinnedIp: '203.0.113.10'});
   expect(result.success).toBe(false);expect(result.error).toBe(PROXY_SESSION_ENDED);
  }else{
   const run=()=>withBrowserProxy(proxy,async bridge=>{
    const u=new URL(bridge!);await new Promise<void>((resolve,reject)=>{const req=http.request({hostname:u.hostname,port:u.port,method:'CONNECT',path:'target.invalid:443'});req.on('connect',(_res,s)=>{s.destroy();resolve();});req.on('error',reject);req.end();});
    return kind==='browser-complete'?{success:true,statusCode:200,body:Buffer.from('actual completed document')}:{success:false,statusCode:0,error:'net::ERR_TUNNEL_CONNECTION_FAILED'};
   });
   if(kind==='browser-complete')expect((await run()).success).toBe(true);
   else await expect(run()).rejects.toThrow(PROXY_SESSION_ENDED);
  }
  expect(attempts).toBe(1);
 }finally{for(const s of sockets)s.destroy();await new Promise<void>(r=>server.close(()=>r()));}
});
