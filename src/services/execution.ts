import { FetchRequest } from '../types';
import { config } from '../config';

export function executionScope(request: FetchRequest, parent?: AbortSignal, maxMs?: number): { signal: AbortSignal; deadlineAt: number; dispose(): void } {
  const controller = new AbortController();
  const deadlineAt = Math.min(request.deadlineAt ?? Infinity, Date.now() + (maxMs ?? request.budgets?.max_total_latency_ms ?? config.maxBudgetMs));
  const abort = () => controller.abort(parent?.reason || new Error('Request cancelled'));
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('Request deadline exceeded')), Math.max(1, deadlineAt - Date.now()));
  timer.unref();
  return {
    signal: controller.signal, deadlineAt,
    dispose() { clearTimeout(timer); parent?.removeEventListener('abort', abort); },
  };
}

export function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || new Error('Request cancelled'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function onAbort(signal: AbortSignal | undefined, cleanup: () => void): () => void {
  if (signal?.aborted) cleanup();
  else signal?.addEventListener('abort', cleanup, { once: true });
  return () => signal?.removeEventListener('abort', cleanup);
}

export function remainingMs(request: FetchRequest, fallback = 30000): number {
  request.signal?.throwIfAborted();
  const remaining = (request.deadlineAt ?? Date.now() + fallback) - Date.now();
  if (remaining <= 0) throw new Error('Request deadline exceeded');
  return Math.max(1, Math.min(fallback, remaining));
}

/** Bound cleanup without leaving the losing timeout alive after a fast close. */
export async function boundedCleanup(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Resource cleanup timed out')), timeoutMs);
      timer.unref();
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
