import type { Page } from 'playwright';
import { setTimeout as delay } from 'node:timers/promises';
import type { FetchRequest, PageAction } from '../types';
import type { StrategyResult } from '../types';
type ActionExecutionResult = NonNullable<StrategyResult['actionResults']>;
import { abortable, remainingMs } from './execution';
import { errMsg } from '../utils/logger';

/** Native Playwright actions. Never retry a submission or replay a failed step. */
export async function executePlaywrightActions(page: Page, request: FetchRequest, beforeStep?: () => Promise<void>): Promise<ActionExecutionResult> {
  const actions = request.actions || [];
  const started = Date.now();
  const result: ActionExecutionResult = { total_actions: actions.length, completed: 0, failed: 0, total_duration_ms: 0, steps: [] };
  let navigationSeen = false;
  const navigated = (frame: any) => { if (frame === page.mainFrame()) navigationSeen = true; };
  page.on('framenavigated', navigated);
  try {
    for (const [step, action] of actions.entries()) {
      const start = Date.now();
      try {
        remainingMs(request);
        if (beforeStep) {
          try { await beforeStep(); }
          catch (error) {
            result.failed++;
            result.steps.push({ step, type: action.type, success: false, duration_ms: Date.now() - start, error: errMsg(error) });
            break;
          }
        }
        if (action.type !== 'wait_for_navigation') navigationSeen = false;
        const value = await abortable(run(action), request.signal);
        if ('delay_after_ms' in action && action.delay_after_ms) {
          await delay(Math.min(action.delay_after_ms, 10000, remainingMs(request)), undefined, { signal: request.signal });
          remainingMs(request);
        }
        result.completed++;
        result.steps.push({ step, type: action.type, success: true, duration_ms: Date.now() - start,
          ...(value !== undefined ? { return_value: value } : {}) });
      } catch (error) {
        result.failed++;
        result.steps.push({ step, type: action.type, success: false, duration_ms: Date.now() - start, error: errMsg(error) });
        if (request.actions_strict !== false || request.signal?.aborted || (request.deadlineAt ?? Infinity) <= Date.now()) break;
      }
    }
  } finally { page.off('framenavigated', navigated); }
  result.total_duration_ms = Date.now() - started;
  return result;

  async function run(action: PageAction): Promise<any> {
    const timeout = remainingMs(request, 'timeout_ms' in action ? action.timeout_ms || 5000 : 5000);
    switch (action.type) {
      case 'click': {
        const target = page.locator(action.selector).first();
        if (action.ignore_if_not_visible) {
          try { await target.waitFor({ state: 'visible', timeout }); }
          catch (error) { if ((error as Error).name === 'TimeoutError') return; throw error; }
        }
        await target.click({ timeout: remainingMs(request, timeout) });
        return;
      }
      case 'fill': {
        const target = page.locator(action.selector).first();
        await target.waitFor({ state: 'visible', timeout });
        if (!(await target.isEditable({ timeout: remainingMs(request, timeout) }))) throw new Error('Fill target is not editable');
        if (action.clear !== false) await target.fill('', { timeout });
        await target.pressSequentially(action.value, { delay: action.delay_ms ?? 0, timeout: remainingMs(request, timeout) });
        if (action.value && !(await target.evaluate((el: any) => el.isContentEditable ? el.textContent : el.value))) throw new Error('Fill target remained empty');
        return;
      }
      case 'select': await page.locator(action.selector).first().selectOption(action.value, { timeout }); return;
      case 'wait_for_selector': await page.locator(action.selector).first().waitFor({ state: action.state || 'visible', timeout }); return;
      case 'wait': {
        const available = remainingMs(request, action.duration_ms || 1);
        await delay(Math.min(action.duration_ms, available), undefined, { signal: request.signal });
        if (available < action.duration_ms) throw new Error('Request deadline exceeded during wait action');
        remainingMs(request);
        return;
      }
      case 'press_key':
        if (action.selector) await page.locator(action.selector).first().press(action.key, { timeout });
        else await page.keyboard.press(action.key);
        return;
      case 'scroll': {
        if (action.selector) { await page.locator(action.selector).first().scrollIntoViewIfNeeded({ timeout }); return; }
        const amount = action.amount_px ?? 500;
        const direction = action.direction || 'down';
        const x = direction === 'left' ? -amount : direction === 'right' ? amount : 0;
        const y = direction === 'up' ? -amount : direction === 'down' ? amount : 0;
        await page.evaluate(`window.scrollBy(${x}, ${y})`);
        return;
      }
      case 'evaluate': return page.evaluate(action.script);
      case 'wait_for_navigation':
        if (navigationSeen) await page.waitForLoadState('domcontentloaded', { timeout });
        else await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: remainingMs(request, action.timeout_ms || 15000) });
        return;
      default: throw new Error(`Unsupported action type: ${(action as any).type}`);
    }
  }
}
