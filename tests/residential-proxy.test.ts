import { config } from '../src/config';
import { residentialProxy, proxyEndpoint, isProxyAccessDenied } from '../src/services/residential-proxy';
import { redact } from '../src/utils/redact';
const original = { provider: config.residentialProxyProvider, country: config.decodoCountry, minutes: config.decodoSessionMinutes, user: process.env.DECODO_USER, password: process.env.DECODO_PWD };
beforeEach(() => { config.residentialProxyProvider='decodo';config.decodoCountry='us';config.decodoSessionMinutes=30;process.env.DECODO_USER='fixture';process.env.DECODO_PWD='p@ss:/#?'; });
afterAll(() => { config.residentialProxyProvider=original.provider;config.decodoCountry=original.country;config.decodoSessionMinutes=original.minutes;
  for(const [k,v] of Object.entries({DECODO_USER:original.user,DECODO_PWD:original.password})) { if(v===undefined) delete process.env[k];else process.env[k]=v; }
});
test('credentials are encoded; all engines/workers derive the same sticky identity for one flow', () => {
 const a=residentialProxy('tenant-a/session-1',true),b=residentialProxy('tenant-a/session-1',true);
 expect(a).toBe(b);expect(residentialProxy('tenant-b/session-1',true)).not.toBe(a);
 const u=new URL(a);expect(u.origin).toBe('https://gate.decodo.com:7000');
 expect(decodeURIComponent(u.password)).toBe('p@ss:/#?');expect(u.username).toMatch(/^user-fixture-country-us-session-[a-f0-9]{32}-sessionduration-30$/);
 expect(proxyEndpoint(a)).toBe('https://gate.decodo.com:7000');
});
test('independent requests get different exits and base prefix is not duplicated', () => {
 process.env.DECODO_USER='user-fixture';expect(new URL(residentialProxy('a',false)).username).toMatch(/^user-fixture-country/);
 expect(residentialProxy('a',false)).not.toBe(residentialProxy('b',false));
});
test('invalid/incomplete configuration fails without falling back to Bright Data or exposing values', () => {
 delete process.env.DECODO_PWD;expect(()=>residentialProxy('a',true)).toThrow('requires both');
 process.env.DECODO_PWD='secret';process.env.DECODO_USER='fixture-country-us';expect(()=>residentialProxy('a',true)).toThrow('base username');
 process.env.DECODO_USER='fixture';config.decodoSessionMinutes=0;expect(()=>residentialProxy('a',true)).toThrow('SESSION_MINUTES');
 config.decodoSessionMinutes=30;config.decodoCountry='USA';expect(()=>residentialProxy('a',true)).toThrow('COUNTRY');
});
test('legacy endpoints remain available only with explicit legacy provider selection', () => {
 config.residentialProxyProvider='brightdata';expect(residentialProxy('a',false)).toBe(config.proxyResidential);
});
test('proxy errors remove authenticated URLs and raw/encoded credentials', () => {
 const value=residentialProxy('a',true);
 const safe=redact(`error ${value} ${process.env.DECODO_PWD} ${encodeURIComponent(process.env.DECODO_PWD!)}`);
 expect(safe).not.toContain('fixture');expect(safe).not.toContain('p@ss');expect(safe).not.toContain('p%40ss');
});

test('target rejections and transient failures are not confused with provider access denial',()=>{
 expect(isProxyAccessDenied({statusCode:403})).toBe(false);
 expect(isProxyAccessDenied({statusCode:0,error:'ERR_INVALID_AUTH_CREDENTIALS'})).toBe(false);
 expect(isProxyAccessDenied({statusCode:0,error:'ERR_PROXY_CONNECTION_FAILED'})).toBe(false);
 expect(isProxyAccessDenied({statusCode:0,error:'Proxy CONNECT failed: 403 Forbidden'})).toBe(true);
 expect(isProxyAccessDenied({statusCode:407})).toBe(true);
});
