/** Puppeteer 25 uses connected; older Rebrowser exposes isConnected(). */
export function browserConnected(browser: { connected?: boolean; isConnected?: () => boolean }): boolean {
  if (typeof browser.connected === 'boolean') return browser.connected;
  return typeof browser.isConnected === 'function' && browser.isConnected();
}
