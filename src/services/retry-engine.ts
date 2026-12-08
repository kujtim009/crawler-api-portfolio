import { config } from '../config';
import { logger } from '../utils/logger';
import { setTimeout as delay } from 'timers/promises';

export interface RetryOptions {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  retryableStatusCodes: number[];
  retryableErrors: string[];
}

const DEFAULT_RETRY_OPTIONS: RetryOptions = {
  maxRetries: config.maxRetries,
  baseDelayMs: config.retryBaseDelayMs,
  maxDelayMs: config.retryMaxDelayMs,
  retryableStatusCodes: [408, 500, 502, 503, 504],
  retryableErrors: ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET'],
};

/**
 * Compute jittered exponential backoff delay.
 * delay = min(maxDelay, baseDelay * 2^attempt) * random(0.5, 1.5)
 */
export function computeBackoffDelay(attempt: number, opts: Pick<RetryOptions, 'baseDelayMs' | 'maxDelayMs'>): number {
  const exponential = opts.baseDelayMs * Math.pow(2, attempt);
  const capped = Math.min(exponential, opts.maxDelayMs);
  const jitter = 0.5 + Math.random(); // 0.5 to 1.5
  return Math.floor(capped * jitter);
}

/**
 * Parse Retry-After header value to delay in milliseconds.
 */
export function parseRetryAfter(retryAfter: string | undefined): number | null {
  if (!retryAfter) return null;

  // Try as seconds
  const seconds = /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter) : NaN;
  if (!isNaN(seconds) && seconds >= 0) {
    return seconds * 1000;
  }

  // Try as HTTP date
  const date = new Date(retryAfter);
  if (!isNaN(date.getTime())) {
    const delayMs = date.getTime() - Date.now();
    return delayMs > 0 ? delayMs : 0;
  }

  return null;
}

export function isRetryable(statusCode: number, errorCode?: string, opts: RetryOptions = DEFAULT_RETRY_OPTIONS): boolean {
  if (statusCode === 429) return true; // Always retryable (rate limited)
  if (opts.retryableStatusCodes.includes(statusCode)) return true;
  if (errorCode && opts.retryableErrors.some(e => errorCode.includes(e))) return true;
  return false;
}

export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  shouldRetry: (result: T, attempt: number) => boolean,
  opts: Partial<RetryOptions> & { signal?: AbortSignal; deadlineAt?: number; delayForResult?: (result: T) => number | undefined } = {}
): Promise<T> {
  const options = { ...DEFAULT_RETRY_OPTIONS, ...opts };
  let lastResult: T | undefined;

  for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
    opts.signal?.throwIfAborted();
    if (attempt > 0) {
      const waitMs = opts.delayForResult?.(lastResult!) ?? computeBackoffDelay(attempt - 1, options);
      if (Date.now() + waitMs >= (opts.deadlineAt ?? Infinity)) return lastResult!;
      logger.debug(`Retry attempt ${attempt}/${options.maxRetries}, waiting ${waitMs}ms`);
      await delay(waitMs, undefined, { signal: opts.signal });
    }
    opts.signal?.throwIfAborted();

    lastResult = await fn(attempt);

    if (!shouldRetry(lastResult, attempt) || attempt === options.maxRetries) {
      return lastResult;
    }
  }

  return lastResult!;
}
