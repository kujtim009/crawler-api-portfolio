import { chromium, firefox, Page, Response } from 'playwright';
import { config } from '../config';
import { FetchRequest, SessionContext, StrategyResult } from '../types';
import { errMsg } from '../utils/logger';
import { browserBackgroundArgs } from '../services/browser-background';
import { fromBrowserCookies, toBrowserCookies } from '../services/browser-cookies';
import { withBrowserProxy } from '../services/browser-proxy';
import { looksLikeInteractiveChallenge } from '../services/challenge-detector';
import { trackDocumentFailure } from '../services/document-failure';
import { trackDocumentResponse } from '../services/document-response';
import { onAbort, remainingMs } from '../services/execution';
import { startPlaywrightCapture } from '../services/network-capture';
import { readReadyPageContent } from '../services/page-readiness';
import { executePlaywrightActions } from '../services/playwright-actions';
import { runRenderer } from '../services/renderer-pool';
import { isSoftBlocked } from '../services/result-normalizer';

interface BrowserOptions {
  browserEngine?: 'chromium' | 'firefox' | 'puppeteer';
  proxyUrl?: string;
  sessionContext?: SessionContext;
}
const closeActiveBrowsers = new Set<() => Promise<void>>();

export async function closePlaywrightBrowsers(): Promise<void> {
  await Promise.all(Array.from(closeActiveBrowsers, close => close()));
}

export function playwrightFetch(request: FetchRequest, options: BrowserOptions = {}): Promise<StrategyResult> {
  return runRenderer(request, scoped => withBrowserProxy(options.proxyUrl, endpoint =>
    render(scoped, options, endpoint!), { signal: scoped.signal, deadlineAt: scoped.deadlineAt, guardTargets: true }));
}

async function launchBrowser(request: FetchRequest, engine: BrowserOptions['browserEngine'], endpoint: string) {
  const isFirefox = engine === 'firefox';
  const proxy = { server: endpoint, bypass: isFirefox ? '' : '<-loopback>' };
  const args = browserBackgroundArgs(['--force-webrtc-ip-handling-policy=disable_non_proxied_udp']);
  const common = {
    headless: !request.render?.headful,
    timeout: remainingMs(request, config.rendererTimeoutMs),
  };
  if (engine === 'puppeteer') {
    // Stock Chromium is launched by Puppeteer. Attach the shared page/action
    // runner over CDP so capture and session semantics match the other engines.
    const puppeteer = await import('puppeteer-core');
    const owner = await puppeteer.launch({
      ...common, executablePath: chromium.executablePath(), defaultViewport: null,
      args: [...args, '--proxy-server=' + endpoint, '--proxy-bypass-list=<-loopback>'],
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      signal: request.signal,
    });
    try {
      const browser = await chromium.connectOverCDP(owner.wsEndpoint(), { timeout: remainingMs(request, config.rendererTimeoutMs) });
      const close = async () => {
        try { await browser.close(); } finally { await owner.close(); }
      };
      return { browser, close, proxy };
    } catch (error) {
      await owner.close().catch(() => {});
      throw error;
    }
  }
  const browser = await (isFirefox ? firefox : chromium).launch({
    ...common, proxy,
    ...(isFirefox ? { firefoxUserPrefs: { 'network.proxy.no_proxies_on': '', 'network.proxy.allow_hijacking_localhost': true, 'media.peerconnection.enabled': false } }
      : { args }),
  });
  return { browser, close: () => browser.close(), proxy: undefined };
}

async function render(request: FetchRequest, options: BrowserOptions, endpoint: string): Promise<StrategyResult> {
  const start = Date.now();
  const launched = await launchBrowser(request, options.browserEngine, endpoint);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= launched.close().catch(() => {});
  closeActiveBrowsers.add(close);
  const unbind = onAbort(request.signal, () => { void close(); });
  const result: StrategyResult = { success: false, statusCode: 0, finalUrl: request.url, headers: {}, body: null,
    timings: { dns: 0, connect: 0, ttfb: 0, download: 0, total: 0 } };
  let page: Page | undefined;
  let capture: ReturnType<typeof startPlaywrightCapture> | undefined;
  let document: ReturnType<typeof trackDocumentResponse<Response>> | undefined;
  let failure: ReturnType<typeof trackDocumentFailure> | undefined;
  try {
    request.signal?.throwIfAborted();
    const context = await launched.browser.newContext({ serviceWorkers: 'block', acceptDownloads: false, proxy: launched.proxy });
    const permittedOrigin = new URL(request.url).origin;
    if (options.sessionContext?.cookies.length) await context.addCookies(toBrowserCookies(options.sessionContext.cookies));
    page = await context.newPage();
    let first = true;
    await context.route('**/*', async route => {
      const outgoing = route.request();
      try {
        const url = new URL(outgoing.url());
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return await route.abort('blockedbyclient');
        if (first && outgoing.isNavigationRequest() && outgoing.frame() === page!.mainFrame()) {
          first = false;
          if (url.origin !== permittedOrigin) return await route.abort('blockedbyclient');
          const headers = { ...outgoing.headers(), ...request.headers };
          for (const key of Object.keys(headers)) if (/^(proxy-|host$|connection$|content-length$)/i.test(key)) delete headers[key];
          // Include request headers only on the initial document. Redirects must
          // never inherit caller-supplied credentials at a different origin.
          if (request.headers && Object.keys(request.headers).length) {
            const response = await route.fetch({ headers, method: request.method, postData: request.body,
              maxRedirects: 0, timeout: remainingMs(request, config.rendererTimeoutMs) });
            try { return await route.fulfill({ response }); } finally { await response.dispose(); }
          }
          return await route.continue({ method: request.method, postData: request.body });
        }
        await route.continue();
      } catch { await route.abort('failed').catch(() => {}); }
    });
    document = trackDocumentResponse<Response>(page);
    failure = trackDocumentFailure(page);
    capture = request.render?.capture_network ? startPlaywrightCapture(page) : undefined;
    await page.goto(request.url, { waitUntil: 'domcontentloaded', timeout: remainingMs(request, config.rendererTimeoutMs) });
    result.timings.ttfb = Date.now() - start;

    const readDocument = async () => {
      const html = await readReadyPageContent(page!, request);
      const latest = document!.current();
      result.statusCode = latest?.status() ?? 0;
      result.headers = { ...(latest?.headers() ?? {}) };
      // Playwright has already decoded the document. page.content() returns UTF-8 here.
      const mediaType = (result.headers['content-type'] || 'text/html').split(';')[0];
      result.headers['content-type'] = mediaType + '; charset=utf-8';
      result.finalUrl = page!.url();
      const limit = Math.min(request.policy?.max_response_bytes ?? config.maxResponseBytes, config.maxResponseBytes);
      if (Buffer.byteLength(html) > limit) throw new Error('Rendered document exceeds the response size limit.');
      result.body = Buffer.from(html);
      result.challengeDetected = looksLikeInteractiveChallenge(result);
      return !result.challengeDetected && ![401, 403, 407, 429].includes(result.statusCode) && !isSoftBlocked(html);
    };

    if (!await readDocument()) return result;
    if (request.actions?.length) {
      result.actionResults = await executePlaywrightActions(page, request, async () => {
        if (!await readDocument()) throw new Error('The site requires verification or denied access. Actions stopped.');
      });
    }
    if (!await readDocument()) return result;
    if (request.render?.wait_for_selector) {
      await page.locator(request.render.wait_for_selector).first().waitFor({
        state: 'visible', timeout: remainingMs(request, config.rendererTimeoutMs),
      });
      if (!await readDocument()) return result;
    }
    if (capture) {
      await capture.drain(remainingMs(request, 1500));
      result.networkCaptures = capture.captures;
    }
    result.cookies = fromBrowserCookies(await context.cookies());
    result.success = result.statusCode >= 200 && result.statusCode < 300 && !result.actionResults?.failed && !failure.current();
    if (failure.current()) result.error = 'Main-document navigation failed: ' + failure.current();
  } catch (error) {
    result.error = failure?.current() ? 'Main-document navigation failed: ' + failure.current() : errMsg(error);
    if (document?.current()) {
      result.statusCode = document.current()!.status();
      result.headers = document.current()!.headers();
    }
    if (page && page.url() !== 'about:blank') result.finalUrl = page.url();
  } finally {
    result.timings.total = Date.now() - start;
    failure?.dispose(); document?.dispose();
    try { await capture?.close(); }
    finally {
      unbind();
      await close();
      closeActiveBrowsers.delete(close);
    }
  }
  return result;
}
