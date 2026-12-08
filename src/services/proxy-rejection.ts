/** Classify only known terminal provider messages; never echo arbitrary headers. */
export function proxySessionEnded(status: number | undefined, message: string | string[] | undefined): boolean {
  if (status !== 502 || typeof message !== 'string') return false;
  return /\bthe session has (?:failed|ended)\b/i.test(message);
}
export const PROXY_SESSION_ENDED = 'Proxy session ended: the provider could not retain this residential session. Start a new session and repeat the navigation from its beginning; do not resume pagination with changed identity.';
