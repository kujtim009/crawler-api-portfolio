import { NetworkCapture } from '../types';

interface CdpSession {
  send(method: any, params?: any): Promise<any>;
  on(event: any, listener: (params: any) => void): any;
  off(event: any, listener: (params: any) => void): any;
  detach(): Promise<any>;
}

/** Playwright's response API also works with Firefox, which has no CDP session. */
export function startPlaywrightCapture(page: import('playwright').Page) {
  const captures: NetworkCapture[] = [];
  const tasks = new Set<Promise<void>>();
  let closed = false;
  let bytes = 0;
  const listener = (response: import('playwright').Response) => {
    const request = response.request();
    if (closed || !['xhr', 'fetch'].includes(request.resourceType()) || captures.length >= 50) return;
    const headers = response.headers();
    const capture: NetworkCapture = { url: response.url(), method: request.method(), status: response.status(),
      mime_type: headers['content-type'] || '', body_size: 0 };
    captures.push(capture);
    if (!/json|text|xml/i.test(capture.mime_type) || capture.status >= 400 || bytes >= 5 * 1024 * 1024 || Number(headers['content-length']) > 512 * 1024) return;
    const task = (async () => {
      try {
        if (await response.finished() || closed) return;
        const body = await response.body();
        if (closed) return;
        capture.body_size = body.length;
        if (body.length <= 512 * 1024 && bytes + body.length <= 5 * 1024 * 1024) {
          bytes += body.length;
          capture.body = body.toString('utf8');
        }
      } catch { /* Closed page or failed response: retain metadata. */ }
    })();
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
  };
  page.on('response', listener);
  return {
    captures,
    async drain(timeoutMs = 2000) {
      const end = Date.now() + Math.max(0, timeoutMs);
      while (!closed && tasks.size && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 25));
    },
    async close() { closed = true; page.off('response', listener); },
  };
}

/** Capture completed responses, not header arrival. Bytes and pending work are bounded. */
export async function startNetworkCapture(cdp: CdpSession) {
  const captures: NetworkCapture[] = [];
  const pending = new Map<string, { url: string; method: string; capture?: NetworkCapture }>();
  const tasks = new Set<Promise<void>>();
  let bytes = 0;
  let closed = false;
  const maxBody = 512 * 1024;
  const maxTotal = 5 * 1024 * 1024;
  await cdp.send('Network.enable', { maxTotalBufferSize: maxTotal, maxResourceBufferSize: maxBody, maxPostDataSize: 0 });
  const request = (event: any) => {
    if (closed || (event.type !== 'XHR' && event.type !== 'Fetch') || pending.size + captures.length >= 50) return;
    pending.set(event.requestId, { url: event.request.url, method: event.request.method });
  };
  const response = (event: any) => {
    const item = pending.get(event.requestId);
    if (!item) return;
    item.capture = { url: item.url, method: item.method, status: event.response.status, mime_type: event.response.mimeType || '', body_size: 0 };
  };
  const finished = (event: any) => {
    const item = pending.get(event.requestId);
    pending.delete(event.requestId);
    if (closed || !item?.capture || captures.length >= 50) return;
    const capture = item.capture;
    captures.push(capture);
    if (!/json|text|xml/i.test(capture.mime_type) || capture.status >= 400 || bytes >= maxTotal || event.encodedDataLength > maxBody) return;
    const task = (async () => {
      try {
        const result = await cdp.send('Network.getResponseBody', { requestId: event.requestId });
        if (closed) return;
        const buffer = Buffer.from(result.body, result.base64Encoded ? 'base64' : 'utf8');
        capture.body_size = buffer.length;
        if (buffer.length <= maxBody && bytes + buffer.length <= maxTotal) { bytes += buffer.length; capture.body = buffer.toString('utf8'); }
      } catch { /* Evicted/oversized body: preserve metadata. */ }
    })();
    tasks.add(task);
    task.finally(() => tasks.delete(task));
  };
  const failed = (event: any) => { pending.delete(event.requestId); };
  const listeners: Array<[string, (event: any) => void]> = [
    ['Network.requestWillBeSent', request], ['Network.responseReceived', response],
    ['Network.loadingFinished', finished], ['Network.loadingFailed', failed],
  ];
  for (const [name, listener] of listeners) cdp.on(name, listener);
  return {
    captures,
    async drain(timeoutMs = 2000) {
      const end = Date.now() + Math.max(0, timeoutMs);
      while (!closed && (pending.size || tasks.size) && Date.now() < end) {
        await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(1, end - Date.now()))));
      }
    },
    async close() {
      closed = true;
      for (const [name, listener] of listeners) cdp.off(name, listener);
      pending.clear();
      try { await cdp.detach(); } catch { /* Page already closed. */ }
    },
  };
}
