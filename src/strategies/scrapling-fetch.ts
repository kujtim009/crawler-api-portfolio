import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { chromium } from 'playwright';
import { config } from '../config';
import { FetchRequest, SessionContext, StrategyResult } from '../types';
import { browserBackgroundArgs } from '../services/browser-background';
import { fromBrowserCookies, toBrowserCookies } from '../services/browser-cookies';
import { withBrowserProxy } from '../services/browser-proxy';
import { looksLikeInteractiveChallenge } from '../services/challenge-detector';
import { onAbort, remainingMs } from '../services/execution';
import { runRenderer } from '../services/renderer-pool';
import { isSoftBlocked } from '../services/result-normalizer';

export const scraplingEnabled = () => process.env.SCRAPLING_ENABLED === 'true';

interface Options { proxyUrl?: string; sessionContext?: SessionContext }

/** Optional Python renderer. Only the Node-owned loopback bridge sees upstream credentials. */
export function scraplingFetch(request: FetchRequest, options: Options = {}): Promise<StrategyResult> {
  return runRenderer(request, async scoped => {
    if (!scraplingEnabled()) throw new Error('Scrapling is disabled. Configure its Python environment and SCRAPLING_ENABLED.');
    if (!options.proxyUrl) throw new Error('Scrapling residential strategies require a configured proxy.');
    if ((request.method || 'GET') !== 'GET' || request.body !== undefined || Object.keys(request.headers || {}).length) {
      throw new Error('Scrapling initial navigation supports GET without custom HTTP headers or a request body.');
    }
    return withBrowserProxy(options.proxyUrl, async endpoint => {
      const { launch } = await import('puppeteer-core');
      const owner = await launch({
        executablePath: process.env.SCRAPLING_EXECUTABLE_PATH || chromium.executablePath(),
        headless: !scoped.render?.headful, defaultViewport: null, signal: scoped.signal,
        timeout: remainingMs(scoped, config.rendererTimeoutMs),
        handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
        args: browserBackgroundArgs(['--proxy-server=' + endpoint, '--proxy-bypass-list=<-loopback>',
          '--force-webrtc-ip-handling-policy=disable_non_proxied_udp']),
      });
      try { return await runWorker(scoped, owner.wsEndpoint(), options.sessionContext); }
      finally { await owner.close().catch(() => {}); }
    }, { signal: scoped.signal, deadlineAt: scoped.deadlineAt, guardTargets: true });
  });
}

async function runWorker(request: FetchRequest, endpoint: string, session?: SessionContext): Promise<StrategyResult> {
  const start = Date.now();
  const limit = Math.min(request.policy?.max_response_bytes ?? config.maxResponseBytes, config.maxResponseBytes);
  const result: StrategyResult = { success: false, statusCode: 0, headers: {}, body: null, finalUrl: request.url,
    timings: { dns: 0, connect: 0, ttfb: 0, download: 0, total: 0 } };
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|TMP|TEMP|TMPDIR|LANG|LC_ALL)$/i.test(name)));
  const child = spawn(process.env.SCRAPLING_PYTHON || 'python', ['-I', '-u',
    path.join(__dirname, '../../scripts/scrapling-browser.py')], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject); child.once('close', resolve);
  });
  // A spawn failure can occur before the stdout loop completes.
  void closed.catch(() => {});
  child.stdin.on('error', () => {}); // Cancellation may close the pipe before a checkpoint acknowledgement.
  const unbind = onAbort(request.signal, () => child.kill());
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let complete = false;
  try {
    child.stdin.write(JSON.stringify({ endpoint, url: request.url, deadline: request.deadlineAt, limit,
      cookies: toBrowserCookies(session?.cookies || []), actions: request.actions || [], strict: request.actions_strict !== false,
      selector: request.render?.wait_for_selector, capture: request.render?.capture_network === true }) + '\n');
    for await (const line of lines) {
      const msg = JSON.parse(line);
      if (msg.type === 'document') {
        if (typeof msg.html !== 'string' || Buffer.byteLength(msg.html) > limit) throw new Error('Rendered document exceeds the response size limit.');
        result.body = Buffer.from(msg.html);
        result.statusCode = msg.status;
        result.finalUrl = msg.url;
        result.headers = msg.headers;
        result.headers['content-type'] = (result.headers['content-type'] || 'text/html').split(';')[0] + '; charset=utf-8';
        result.challengeDetected = looksLikeInteractiveChallenge(result);
        if (result.timings.ttfb === 0) result.timings.ttfb = Date.now() - start;
        const allowed = result.statusCode >= 200 && result.statusCode < 300 && !result.challengeDetected && !isSoftBlocked(msg.html);
        child.stdin.write(JSON.stringify({ allowed }) + '\n');
      } else if (msg.type === 'error') {
        result.error = String(msg.message).replaceAll(endpoint, '[local browser]');
      } else if (msg.type === 'complete') {
        result.cookies = fromBrowserCookies(msg.cookies);
        result.actionResults = msg.actions;
        result.networkCaptures = msg.captures;
        complete = true;
      } else throw new Error('Invalid Scrapling worker response.');
    }
    const code = await closed;
    if (code !== 0 || !complete) result.error ??= 'Scrapling worker stopped before completing the request.';
    result.success = complete && code === 0 && !result.error && !result.actionResults?.failed && !result.challengeDetected &&
      result.statusCode >= 200 && result.statusCode < 300 && !!result.body && !isSoftBlocked(result.body.toString());
    result.timings.total = Date.now() - start;
    return result;
  } finally {
    unbind(); lines.close(); child.stdin.destroy();
    if (child.exitCode === null) child.kill();
    await closed.catch(() => {});
  }
}
