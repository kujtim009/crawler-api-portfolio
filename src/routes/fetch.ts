import { Router, Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';
import { fetchHtml } from '../services/orchestrator';
import { dispatch, distributedEnabled } from '../services/distributed';
import { validateFetchRequest } from '../middleware/request-validator';
import { FetchRequest, FetchSuccessResponse, FetchErrorResponse, FetchResponse } from '../types';
import { logger, errMsg } from '../utils/logger';
import { addRequestLog } from '../services/request-log';
import { config } from '../config';
import { httpStatusForFetchResponse, sendJsonError } from '../utils/api-response';
import { observeResponseDelivery } from '../utils/response-delivery';

export const fetchRouter = Router();

fetchRouter.post('/v1/fetch/html', requireJsonRequestBody, validateFetchRequest, async (req: Request, res: Response) => {
  const originalRequest = req.body as FetchRequest;
  const request = normalizeRequestDefaults(originalRequest);
  const deadlineMs = getApiResponseDeadlineMs(request);
  const startTime = Date.now();
  const prepareDelivery = observeResponseDelivery(req, res);
  const controller = new AbortController();
  const disconnected = () => { if (!res.writableEnded) controller.abort(new Error('Client disconnected')); };
  req.once('aborted', disconnected);
  res.once('close', disconnected);

  try {
    const execute = distributedEnabled() ? dispatch : fetchHtml;
    const result = await withApiResponseDeadline(() => execute(request, controller.signal, String(req.headers['x-api-key'] || '')), request, deadlineMs, () => controller.abort(new Error('API deadline exceeded')));
    const elapsed = Date.now() - startTime;

    if (res.destroyed) return;

    // Determine status code for HTTP response
    const httpStatus = httpStatusForFetchResponse(result);
    if (!('html' in result) && result.error.code === 'SERVER_BUSY') {
      res.setHeader('Retry-After', String(result.retry_after_seconds || 5));
      res.setHeader('Cache-Control', 'no-store');
    }

    res.setHeader('X-FGX-Response', 'app-json');
    prepareDelivery(result.trace_id, Buffer.byteLength(JSON.stringify(result), 'utf8'));
    res.status(httpStatus).type('application/json').json(result);

    // Log the request
    const isSuccess = 'html' in result;
    const successResult = isSuccess ? result as FetchSuccessResponse : undefined;
    const errorResult = !isSuccess ? result as FetchErrorResponse : undefined;

    addRequestLog({
      id: result.trace_id,
      timestamp: new Date().toISOString(),
      url: originalRequest.url,
      method: originalRequest.method || 'GET',
      strategy: successResult?.retrieval?.strategy || errorResult?.retrieval?.strategy || 'unknown',
      statusCode: successResult?.status_code || errorResult?.status_code || 0,
      httpStatus,
      rendered: result.retrieval?.rendered || false,
      attempts: successResult?.retrieval?.attempts || errorResult?.retrieval?.attempts || 0,
      totalMs: elapsed,
      errorCode: errorResult?.error?.code,
      errorMessage: errorResult?.error?.message,
      traceId: result.trace_id,
      apiKey: maskApiKey(req.headers['x-api-key'] as string || ''),
      siteDifficulty: successResult?.site_analysis?.difficulty,
      difficultyScore: successResult?.site_analysis?.difficulty_score,
      antibotProvider: successResult?.site_analysis?.antibot_provider || undefined,
      challengeDetected: successResult?.site_analysis?.challenge_detected,
      cacheStatus: successResult?.cache?.status || undefined,
      proxyType: successResult?.retrieval?.proxy_type || errorResult?.retrieval?.proxy_type || undefined,
    }).catch(() => {});

    logger.info('Request result prepared', {
      url: request.url,
      httpStatus,
      elapsed,
      traceId: result.trace_id,
    });
  } catch (err) {
    logger.error('Unhandled error in fetch handler', { error: errMsg(err), stack: (err as Error).stack });
    if (!res.headersSent) {
      sendJsonError(res, 500, 'INTERNAL_ERROR', 'An internal error occurred.');
    }
  } finally {
    req.off('aborted', disconnected);
    res.off('close', disconnected);
  }
});

fetchRouter.all('/v1/fetch/html', (_req: Request, res: Response) => {
  res.setHeader('Allow', 'POST');
  sendJsonError(res, 405, 'METHOD_NOT_ALLOWED', 'Use POST for /v1/fetch/html.');
});

function requireJsonRequestBody(req: Request, res: Response, next: NextFunction): void {
  const contentLength = Number(req.headers['content-length'] || '0');
  const hasBody = contentLength > 0 || (req.headers['transfer-encoding'] !== undefined && req.headers['content-type'] !== undefined);
  if (hasBody && !req.is('application/json')) {
    sendJsonError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json for /v1/fetch/html.');
    return;
  }
  next();
}

function maskApiKey(key: string): string {
  if (key.length <= 8) return '****';
  return key.substring(0, 4) + '****' + key.substring(key.length - 4);
}

function getApiResponseBufferMs(): number {
  const configured = Number(config.apiResponseBufferMs);
  return Number.isFinite(configured) && configured > 0 ? configured : 120000;
}

/**
 * Compute the hard HTTP response deadline for a request. This is a pure safety
 * net: it is the request's total waterfall budget PLUS a generous buffer, so
 * the deadline always sits above the maximum time the waterfall can take. The
 * client therefore waits for the full waterfall to resolve (success or final
 * failure) instead of receiving a premature 504 while the backend keeps working.
 * `apiResponseTimeoutMs` only acts as an absolute floor.
 */
function getApiResponseDeadlineMs(request: FetchRequest): number {
  const budgetMs = request.budgets?.max_total_latency_ms ?? config.maxBudgetMs;
  const deadline = budgetMs + getApiResponseBufferMs();
  const floor = Number(config.apiResponseTimeoutMs);
  return Number.isFinite(floor) && floor > deadline ? floor : deadline;
}

/**
 * Apply request defaults WITHOUT shrinking the budget. The full requested
 * budget is preserved so the waterfall is never cut short to fit a deadline —
 * the deadline is derived from the budget instead (see getApiResponseDeadlineMs).
 * A single render attempt is still capped to the total budget so one strategy
 * cannot consume more time than the request is allowed in total.
 */
function normalizeRequestDefaults(request: FetchRequest): FetchRequest {
  const budgetMs = request.budgets?.max_total_latency_ms ?? config.maxBudgetMs;
  const requestedRenderWait = request.render?.max_wait_ms ?? config.rendererTimeoutMs;
  const cappedRenderWait = Math.min(requestedRenderWait, Math.max(1000, budgetMs));

  return {
    ...request,
    budgets: {
      ...request.budgets,
      max_total_latency_ms: budgetMs,
    },
    render: {
      ...request.render,
      mode: request.render?.mode || 'auto',
      max_wait_ms: cappedRenderWait,
    },
  };
}

function syntheticStrategyFor(request: FetchRequest, kind: 'timeout' | 'error'): string {
  if (request.strategy) return request.strategy;
  return kind === 'timeout' ? 'waterfall_timeout' : 'waterfall_error';
}

function withApiResponseDeadline(workFactory: () => Promise<FetchResponse>, request: FetchRequest, timeoutMs: number, onTimeout?: () => void): Promise<FetchResponse> {
  let settled = false;

  return new Promise<FetchResponse>((resolve) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      onTimeout?.();
      const traceId = randomUUID();
      logger.warn('Fetch API response deadline exceeded', {
        traceId,
        url: request.url,
        timeoutMs,
      });
      resolve({
        trace_id: traceId,
        final_url: request.url,
        status_code: 504,
        error: {
          code: 'TIMEOUT',
          message: `Fetch exceeded API response deadline of ${timeoutMs}ms. Try a smaller budget or a more specific strategy.`,
        },
        retrieval: {
          strategy: syntheticStrategyFor(request, 'timeout') as any,
          rendered: false,
          proxy_type: 'none',
          attempts: 0,
        },
      } as FetchErrorResponse);
    }, timeoutMs);

    Promise.resolve()
      .then(workFactory)
      .then((result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      })
      .catch((err) => {
        const message = errMsg(err);
        if (settled) {
          logger.error('Fetch work failed after API deadline response', {
            url: request.url,
            error: message,
          });
          return;
        }
        settled = true;
        clearTimeout(timer);
        const traceId = randomUUID();
        logger.error('Fetch work failed before API deadline', {
          traceId,
          url: request.url,
          error: message,
        });
        resolve({
          trace_id: traceId,
          final_url: request.url,
          status_code: 500,
          error: {
            code: 'INTERNAL_ERROR',
            message: 'An internal error occurred.',
          },
          retrieval: {
            strategy: syntheticStrategyFor(request, 'error') as any,
            rendered: false,
            proxy_type: 'none',
            attempts: 0,
          },
        } as FetchErrorResponse);
      });
  });
}
