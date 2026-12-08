/** Retain a failed main-document navigation across a later selector timeout. */
export function trackDocumentFailure(page: {
  mainFrame(): unknown;
  on(event: any, listener: (request: any) => void): unknown;
  off(event: any, listener: (request: any) => void): unknown;
}) {
  let failure: string | undefined;
  const main = (request: any) => {
    try { return request.isNavigationRequest() && request.frame() === page.mainFrame(); }
    catch { return false; }
  };
  const started = (request: any) => { if (main(request)) failure = undefined; };
  const failed = (request: any) => {
    if (!main(request)) return;
    const details = request.failure();
    const text = typeof details === 'string' ? details : details?.errorText;
    if (text) failure = String(text).slice(0, 300);
  };
  page.on('request', started); page.on('requestfailed', failed);
  return { current: () => failure, dispose: () => {
    page.off('request', started); page.off('requestfailed', failed);
  } };
}
