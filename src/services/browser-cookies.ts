import { SessionCookie } from '../types';

/** Browser APIs use Unix seconds; the FGX session store uses milliseconds. */
export function fromBrowserCookies(cookies: Array<Omit<SessionCookie, 'hostOnly'>>): SessionCookie[] {
  return cookies.map(c => ({ name: c.name, value: c.value, domain: c.domain.replace(/^\./, ''), path: c.path || '/',
    hostOnly: !c.domain.startsWith('.'), httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite,
    ...(typeof c.expires === 'number' && c.expires > 0 ? { expires: c.expires * 1000 } : {}) }));
}

export function toBrowserCookies(cookies: SessionCookie[]): Array<Omit<SessionCookie, 'hostOnly'>> {
  return cookies.map(c => ({ name: c.name, value: c.value,
    domain: c.hostOnly ? c.domain.replace(/^\./, '') : '.' + c.domain.replace(/^\./, ''),
    path: c.path || '/', httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite,
    ...(typeof c.expires === 'number' && c.expires > 0 ? { expires: Math.floor(c.expires / 1000) } : {}) }));
}
