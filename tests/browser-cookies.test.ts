import { fromBrowserCookies, toBrowserCookies } from '../src/services/browser-cookies';

test('persistent cookies round-trip in milliseconds without widening host-only scope', () => {
  const seconds = Math.floor(Date.now() / 1000) + 3600;
  const incoming = [{ name: 'id', value: 'fixture', domain: 'example.test', path: '/', expires: seconds,
    httpOnly: true, secure: true, sameSite: 'Lax' as const }];
  const stored = fromBrowserCookies(incoming);
  expect(stored[0]).toEqual({ ...incoming[0], expires: seconds * 1000, hostOnly: true });
  expect(stored[0].expires).toBeGreaterThan(Date.now());
  expect(toBrowserCookies(JSON.parse(JSON.stringify(stored)))).toEqual(incoming);
});

test('domain cookies retain subdomain scope; session cookies have no persistent expiry', () => {
  const stored = fromBrowserCookies([{ name: 'sid', value: 'fixture', domain: '.example.test', path: '/', expires: -1 }]);
  expect(stored[0].hostOnly).toBe(false);
  expect(stored[0]).not.toHaveProperty('expires');
  expect(toBrowserCookies(stored)[0]).toMatchObject({ domain: '.example.test' });
  expect(toBrowserCookies(stored)[0]).not.toHaveProperty('expires');
});
