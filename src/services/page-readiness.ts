import { setTimeout as delay } from 'node:timers/promises';
import { FetchRequest } from '../types';
import { abortable, executionScope, remainingMs } from './execution';
import { needsJavaScriptRendering } from './result-normalizer';

// Only retry reads whose document disappeared during navigation. Closed browsers,
// invalid selectors and arbitrary script errors must still fail immediately.
function isNavigationReadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  return /Execution context was destroyed|Cannot find context with specified id|Cannot find context with id|Unable to retrieve content because the page is navigating/i.test(message);
}

async function readDuringNavigation<T>(read: () => Promise<T>, request: FetchRequest): Promise<T> {
  remainingMs(request);
  const scope = executionScope(request, request.signal);
  let recovery: ReturnType<typeof executionScope> | undefined;
  try {
    for (;;) {
      const active = recovery ?? scope;
      active.signal.throwIfAborted();
      try {
        return await abortable(read(), active.signal);
      } catch (error) {
        active.signal.throwIfAborted();
        if (!isNavigationReadError(error)) throw error;
        // Start the recovery allowance only after a navigation error; ordinary
        // large-page reads retain the existing request budget.
        recovery ??= executionScope({ ...request, deadlineAt: scope.deadlineAt }, scope.signal, 3000);
        await delay(Math.min(100, remainingMs({ ...request, deadlineAt: recovery.deadlineAt })), undefined, { signal: recovery.signal });
      }
    }
  } finally { recovery?.dispose(); scope.dispose(); }
}

/** Retry only HTML capture, never navigation, request submission or page actions. */
export function readPageContent(page: { content(): Promise<string> }, request: FetchRequest): Promise<string> {
  return readDuringNavigation(() => page.content(), request);
}

/** Final capture must not accept a partially received document after an action.
 * Network idle can occur between chunks of a main-document response. A heading
 * or result container can also exist before the parser receives the data rows.
 * This waits for parsing, not all images/analytics or application-specific data.
 */
export async function readReadyPageContent(page: { content(): Promise<string>; evaluate(expression: string): Promise<any> }, request: FetchRequest): Promise<string> {
  const scope = executionScope(request, request.signal);
  const bounded = { ...request, signal: scope.signal, deadlineAt: scope.deadlineAt };
  const parsed = () => readDuringNavigation(() => page.evaluate('document.readyState !== "loading"'), bounded);
  try {
    for (;;) {
      scope.signal.throwIfAborted();
      if (await parsed()) {
        const html = await readPageContent(page, bounded);
        // A navigation can start between the first check and HTML capture.
        if (await parsed()) return html;
      }
      await delay(Math.min(100, remainingMs(bounded)), undefined, { signal: scope.signal });
    }
  } finally { scope.dispose(); }
}

/** Wait for a requested element or an empty application shell, not arbitrary text length. */
export async function waitForPageContent(page: { content(): Promise<string>; evaluate(expression: string): Promise<any> }, request: FetchRequest): Promise<void> {
  await delay(Math.min(250, remainingMs(request)), undefined, { signal: request.signal });
  const selector = request.render?.wait_for_selector;
  const end = Date.now() + Math.max(0, remainingMs(request, selector ? 30000 : 5000) - 500);
  do {
    request.signal?.throwIfAborted();
    if (selector) {
      if (await readDuringNavigation(() => page.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), { ...request, deadlineAt: Math.min(request.deadlineAt ?? Infinity, end) })) return;
    } else {
      const body = await readPageContent(page, { ...request, deadlineAt: Math.min(request.deadlineAt ?? Infinity, end) });
      if (!needsJavaScriptRendering({ body, headers: { 'content-type': 'text/html' } } as any)) return;
    }
    await delay(Math.min(100, remainingMs(request)), undefined, { signal: request.signal });
  } while (Date.now() < end);
  if (selector) throw new Error(`Content readiness selector was not found: ${selector}`);
}
