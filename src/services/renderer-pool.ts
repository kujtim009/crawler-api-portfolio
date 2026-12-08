import { config } from '../config';
import { FetchRequest, StrategyResult } from '../types';
import { abortable, executionScope } from './execution';
import { errMsg } from '../utils/logger';

let active = 0;
type Waiter = { grant: () => void; signal?: AbortSignal; abort: () => void };
const queue: Waiter[] = [];
export function getRendererStats() { return { active, queued: queue.length }; }

export function acquireRenderer(signal?: AbortSignal): Promise<() => void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const grant = () => {
      signal?.removeEventListener('abort', abort);
      active++;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        active--;
        drain();
      });
    };
    const abort = () => {
      const index = queue.indexOf(waiter);
      if (index >= 0) queue.splice(index, 1);
      reject(signal?.reason || new Error('Renderer wait cancelled'));
    };
    const waiter = { grant, signal, abort };
    if (active < config.rendererMaxConcurrency && queue.length === 0) grant();
    else if (queue.length >= 50) reject(new Error('Renderer queue is full'));
    else { queue.push(waiter); signal?.addEventListener('abort', abort, { once: true }); }
  });
}

function drain() {
  while (queue.length && active < config.rendererMaxConcurrency) {
    const waiter = queue.shift()!;
    if (waiter.signal?.aborted) waiter.abort();
    else waiter.grant();
  }
}

/** All browser engines share capacity; an aborted launch keeps its slot until cleaned up. */
export async function runRenderer(request: FetchRequest, task: (request: FetchRequest) => Promise<StrategyResult>): Promise<StrategyResult> {
  const started = Date.now();
  const scope = executionScope(request, request.signal);
  let attempt: ReturnType<typeof executionScope> | undefined;
  let rendererBudgetMs: number | undefined;
  let rendererOwnsDeadline = false;
  try {
    const release = await acquireRenderer(scope.signal);
    rendererBudgetMs = request.render?.max_wait_ms ?? config.rendererTimeoutMs;
    rendererOwnsDeadline = rendererBudgetMs !== undefined && Date.now() + rendererBudgetMs < scope.deadlineAt;
    attempt = executionScope({ ...request, deadlineAt: scope.deadlineAt }, scope.signal, rendererBudgetMs);
    const activeAttempt = attempt;
    // An explicitly requested render wait also governs selector/action waits.
    // Preserve engine defaults when omitted and preserve per-action overrides.
    const actions = request.actions?.map(action =>
      request.render?.max_wait_ms !== undefined &&
      ['click', 'fill', 'select', 'wait_for_selector', 'wait_for_navigation'].includes(action.type) &&
      (!('timeout_ms' in action) || action.timeout_ms === undefined)
        ? { ...action, timeout_ms: request.render.max_wait_ms } : action);
    const work = Promise.resolve().then(() => task({ ...request, actions, signal: activeAttempt.signal, deadlineAt: activeAttempt.deadlineAt }));
    // Do not release a slot while its browser launch/cleanup is still running.
    const tracked = work.finally(() => { release(); activeAttempt.dispose(); });
    return await abortable(tracked, attempt.signal);
  } catch (error) {
    return { success: false, statusCode: 0, headers: {}, body: null, finalUrl: request.url,
      timings: { dns: 0, connect: 0, ttfb: 0, download: 0, total: Date.now() - started },
      error: attempt?.signal.aborted && !scope.signal.aborted && rendererOwnsDeadline
        ? `Renderer deadline exceeded (${rendererBudgetMs} ms; includes browser startup, navigation, readiness and actions). The overall request budget does not extend render.max_wait_ms.`
        : errMsg(error) };
  } finally { scope.dispose(); }
}
