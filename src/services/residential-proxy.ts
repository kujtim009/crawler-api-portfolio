import { createHash } from 'crypto';
import { config } from '../config';

/** Credentials remain in each worker's environment, outside dashboard config/job payloads. */
export function residentialProxy(flowKey: string, session: boolean): string {
  if (config.residentialProxyProvider === 'brightdata') {
    return session && config.proxyResidentialSticky ? config.proxyResidentialSticky : config.proxyResidential;
  }
  if (config.residentialProxyProvider !== 'decodo') throw new Error('Invalid residential proxy provider');
  const user = process.env.DECODO_USER || '';
  const password = process.env.DECODO_PWD || '';
  if (!user || !password || /[\r\n]/.test(user + password)) {
    throw new Error('Decodo requires both DECODO_USER and DECODO_PWD');
  }
  if (/-(country|city|state|session|sessionduration|asn|zip|continent|geohash|session_iplock)-/i.test(user)) {
    throw new Error('DECODO_USER must be the base username without targeting parameters');
  }
  const country = config.decodoCountry;
  const minutes = config.decodoSessionMinutes;
  if (country && !/^[a-z]{2}$/.test(country)) throw new Error('Invalid DECODO_COUNTRY');
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('Invalid DECODO_SESSION_MINUTES');
  // A request retains one exit across subresources/engine retries. Explicit sessions
  // use the same tenant-scoped key on every worker; independent requests get new keys.
  const id = createHash('sha256').update(flowKey).digest('hex').slice(0, 32);
  const username = (user.startsWith('user-') ? user : 'user-' + user)
    + (country ? '-country-' + country : '') + '-session-' + id + '-sessionduration-' + minutes;
  const url = new URL('https://gate.decodo.com:7000');
  url.username = username;
  url.password = password;
  return url.href.replace(/\/$/, '');
}

/** Persist only the endpoint, never service credentials, in shared session snapshots. */
export function proxyEndpoint(url: string): string {
  if (!url) return '';
  const parsed = new URL(url);
  parsed.username = ''; parsed.password = '';
  return parsed.href.replace(/\/$/, '');
}

/** A proxy handshake rejection is distinct from a target's HTTP 403. */
export function isProxyAccessDenied(result: { statusCode: number; error?: string }): boolean {
  return result.statusCode === 407 || /Proxy CONNECT failed: (400|403|407)\b/i.test(result.error || '');
}

export function validateResidentialProxy(): void { residentialProxy('startup-validation', false); }
