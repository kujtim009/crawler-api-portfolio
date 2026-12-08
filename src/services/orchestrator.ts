import { canReplaySearch } from './action-replay';
import { randomUUID, createHash } from 'crypto';
import {
  FetchRequest,
  FetchResponse,
  FetchSuccessResponse,
  FetchErrorResponse,
  StrategyResult,
  RetrievalMetadata,
  StrategyName,
  SessionContext,
  SiteAnalysisResult,
} from '../types';
import { validateUrl, UrlValidationError, ValidatedUrl } from './url-validator';
import { httpFetch } from '../strategies/http-fetch';
import { scraplingEnabled, scraplingFetch } from '../strategies/scrapling-fetch';
import { playwrightFetch } from '../strategies/playwright-fetch';
import { looksLikeInteractiveChallenge, analyzeSite } from './challenge-detector';
import { normalizeResult, isSuccessfulHtml, isSoftBlocked, needsJavaScriptRendering } from './result-normalizer';
import { createBudget, costTierAllows } from './budget';
import { isRetryable, computeBackoffDelay, parseRetryAfter, withRetry } from './retry-engine';
import { getCircuitBreaker, CircuitOpenError } from './circuit-breaker';
import {
  getDomainIntel, recordStrategyOutcome, shouldSkipStrategy, getRecommendedStrategy,
  DomainIntel, updateSiteConfigOnSuccess, recordCompleteFailure, getThrottleBackoffSeconds, getStrategyTier,
} from './domain-intelligence';
import { acquireSession, updateSession, releaseSession, getSessionMeta, SessionLockedError } from './session-store';
import { buildCacheKey, shouldUseCache, computeTtlMs, getCachedResponse, storeCachedResponse } from './response-cache';
import { logger, errMsg } from '../utils/logger';
import { config } from '../config';
import { abortable, executionScope } from './execution';
import { residentialProxy, proxyEndpoint, isProxyAccessDenied } from './residential-proxy';

// ─── Global Concurrency Limiter ──────────────────────────────────────────────
// Limits total in-flight fetch operations across all strategies to prevent
// resource exhaustion (file descriptors, memory, CPU) during burst traffic.
const MAX_GLOBAL_CONCURRENT = parseInt(process.env.MAX_GLOBAL_CONCURRENT || '50', 10);
let globalInFlight = 0;

export function getGlobalInFlight(): number {
  return globalInFlight;
}

// ─── Idempotency Deduplication ───────────────────────────────────────────────
// If a request with the same idempotency_key is already in-flight, wait for it
// and return the same result instead of hitting the target site again.
interface SharedFetch {
  work: Promise<FetchResponse>;
  controller: AbortController;
  subscribers: number;
}
const inflightRequests = new Map<string, SharedFetch>();

async function subscribeFetch(entry: SharedFetch, request: FetchRequest, traceId: string, signal?: AbortSignal): Promise<FetchResponse> {
  entry.subscribers++;
  try {
    const response = await abortable(entry.work, signal);
    return { ...response, trace_id: traceId };
  } catch (error) {
    if (signal?.aborted) return makeError(traceId, request.url, 'TIMEOUT', 'Request cancelled by caller.');
    throw error;
  } finally {
    if (--entry.subscribers === 0) entry.controller.abort(new Error('No request subscribers remain'));
  }
}

interface StrategyDef {
  name: StrategyName;
  costTier: 'low' | 'medium' | 'high';
  rendered: boolean;
  proxyUsed: boolean;
  proxyType: 'none' | 'datacenter' | 'residential';
  browserEngine?: RetrievalMetadata['browser_engine'];
  /** Effective proxy URL this strategy connects through ('' = direct). Persisted to
   *  the session on success so the binding can be reported and reused. */
  proxyUrl: string;
  execute: (request: FetchRequest, sessionContext?: SessionContext, pinnedIp?: string) => Promise<StrategyResult>;
}

function supportsScraplingRequest(request: FetchRequest): boolean {
  return (request.method ?? 'GET') === 'GET' && request.body === undefined
    && Object.keys(request.headers ?? {}).length === 0;
}

function buildStrategies(request: FetchRequest, proxyFlowKey: string): StrategyDef[] {
  const strategies: StrategyDef[] = [];
  const renderMode = request.render?.mode || 'auto';

  // Sticky proxy binding: a session should keep the same exit IP across requests.
  // If dedicated sticky BPM ports are configured, route session requests through
  // them so the IP is held; otherwise fall back to the normal rotating ports.
  const isSession = !!request.session_id;
  const dcProxy = isSession && config.proxyDcSticky ? config.proxyDcSticky : config.proxyDc;
  const hasDcProxy = !!dcProxy;
  const resProxy = residentialProxy(proxyFlowKey, isSession);
  const hasResProxy = !!resProxy;

  // Tier 1: Direct HTTP fetch (cheapest, fastest)
  strategies.push({
    name: 'http_fetch',
    costTier: 'low',
    rendered: false,
    proxyUsed: false,
    proxyType: 'none',
    proxyUrl: '',
    execute: (req, sc, pinnedIp) => httpFetch(req, { sessionContext: sc, pinnedIp }),
  });

  // Tier 2: HTTP through data center proxy
  if (hasDcProxy) {
    strategies.push({
      name: 'http_fetch_dc_proxy',
      costTier: 'medium',
      rendered: false,
      proxyUsed: true,
      proxyType: 'datacenter',
      proxyUrl: dcProxy,
      execute: (req, sc) => httpFetch(req, { proxyUrl: dcProxy, sessionContext: sc }),
    });
  }

  if (renderMode === 'never') return strategies;
  function addBrowser(name: StrategyName, engine: 'chromium' | 'firefox' | 'puppeteer' | 'scrapling',
    proxyType: StrategyDef['proxyType'], proxyUrl = '', headful = false) {
    const browserEngine = engine === 'puppeteer' ? 'puppeteer-chromium'
      : engine === 'scrapling' ? 'scrapling-chromium' : `playwright-${engine}` as const;
    strategies.push({
      name, rendered: true, costTier: proxyType === 'none' ? 'medium' : 'high',
      proxyUsed: !!proxyUrl, proxyType, proxyUrl, browserEngine,
      execute: (req, sessionContext) => {
        const scoped: FetchRequest = headful
          ? { ...req, render: { ...req.render, mode: req.render?.mode ?? 'always', headful: true } }
          : req;
        if (engine === 'scrapling') return scraplingFetch(scoped, { proxyUrl, sessionContext });
        return playwrightFetch(scoped, { browserEngine: engine, proxyUrl, sessionContext });
      },
    });
  }
  addBrowser('playwright_chromium', 'chromium', 'none');
  addBrowser('playwright_firefox', 'firefox', 'none');
  if (hasDcProxy) addBrowser('playwright_chromium_dc_proxy', 'chromium', 'datacenter', dcProxy);
  if (hasResProxy) {
    addBrowser('playwright_chromium_res_proxy', 'chromium', 'residential', resProxy);
    addBrowser('playwright_firefox_res_proxy', 'firefox', 'residential', resProxy);
  }
  addBrowser('render_fetch', 'puppeteer', 'none');
  if (hasDcProxy) addBrowser('render_fetch_dc_proxy', 'puppeteer', 'datacenter', dcProxy);
  if (hasResProxy) addBrowser('render_fetch_res_proxy', 'puppeteer', 'residential', resProxy);
  addBrowser('headful_render', 'puppeteer', 'none', '', true);
  if (hasResProxy) {
    addBrowser('headful_render_res_proxy', 'puppeteer', 'residential', resProxy, true);
    if (scraplingEnabled() && supportsScraplingRequest(request)) {
      addBrowser('scrapling_render_res_proxy', 'scrapling', 'residential', resProxy);
      addBrowser('scrapling_headful_res_proxy', 'scrapling', 'residential', resProxy, true);
    }
  }
  return strategies;
}

function capRequestToRemainingBudget(request: FetchRequest, remainingMs: number): FetchRequest {
  const boundedRemainingMs = Math.max(1, remainingMs);
  const currentRender = request.render || { mode: 'auto' as const };
  const requestedRenderWait = currentRender.max_wait_ms ?? config.rendererTimeoutMs;

  return {
    ...request,
    budgets: {
      ...request.budgets,
      max_total_latency_ms: boundedRemainingMs,
    },
    render: {
      ...currentRender,
      max_wait_ms: Math.min(requestedRenderWait, boundedRemainingMs),
    },
  };
}

export async function fetchHtml(request: FetchRequest, signal?: AbortSignal, tenant = '', sessionStoreKey?: string): Promise<FetchResponse> {
  // Never trust internal execution fields supplied in JSON.
  request = { ...request, signal: undefined, deadlineAt: undefined };
  const traceId = randomUUID();
  if (signal?.aborted) return makeError(traceId, request.url, 'TIMEOUT', 'Request cancelled by caller.');

  // Idempotency deduplication: if the same key is already in-flight, piggyback
  const idempotencyKey = request.idempotency_key
    ? createHash('sha256').update(tenant + JSON.stringify(request)).digest('hex') : undefined;
  if (idempotencyKey && inflightRequests.has(idempotencyKey)) {
    logger.info('Idempotency dedup: piggybacking on in-flight request', { traceId, idempotencyKey });
    return subscribeFetch(inflightRequests.get(idempotencyKey)!, request, traceId, signal);
  }

  // Global concurrency check — reject early if at capacity
  if (globalInFlight >= MAX_GLOBAL_CONCURRENT) {
    return makeError(traceId, request.url, 'SERVER_BUSY',
      `Server at max concurrency (${globalInFlight}/${MAX_GLOBAL_CONCURRENT}). Retry later.`
    );
  }

  globalInFlight++;

  const sharedController = idempotencyKey ? new AbortController() : undefined;
  const parentSignal = sharedController?.signal ?? signal;
  const work = (async () => {
    const scope = executionScope(request, parentSignal);
    // Returning a timeout does not mean the underlying execution has stopped.
    // Keep admission and dedup ownership until its cleanup actually settles.
    const execution = fetchHtmlInner({ ...request, signal: scope.signal, deadlineAt: scope.deadlineAt }, traceId, tenant, sessionStoreKey)
      .finally(() => {
        scope.dispose();
        globalInFlight--;
        if (idempotencyKey) inflightRequests.delete(idempotencyKey);
      });
    try {
      return await abortable(execution, scope.signal);
    } catch (error) {
      if (scope.signal.aborted) return makeError(traceId, request.url, 'TIMEOUT', parentSignal?.aborted
        ? 'Request cancelled by caller.'
        : `Total retrieval deadline exceeded (${request.budgets?.max_total_latency_ms ?? config.maxBudgetMs} ms).`);
      throw error;
    }
  })();

  if (idempotencyKey) {
    const entry = { work, controller: sharedController!, subscribers: 0 };
    inflightRequests.set(idempotencyKey, entry);
    return subscribeFetch(entry, request, traceId, signal);
  }
  return work;
}

async function fetchHtmlInner(request: FetchRequest, traceId: string, tenant: string, sessionStoreKey?: string): Promise<FetchResponse> {
  // Distributed workers supply the key used to restore their DB snapshot.
  // Local callers need the same tenant isolation; never key cookies by public ID alone.
  const sessionStoreId = request.session_id ? sessionStoreKey || createHash('sha256')
    .update(JSON.stringify([tenant, request.session_id])).digest('hex') : undefined;
  // Wall-clock start of the whole waterfall. result.timings.total only reflects the
  // final (successful) strategy, so logging that as totalMs grossly understates the
  // real time spent escalating through earlier strategies. Track cumulative elapsed.
  const waterfallStart = Date.now();
  // 1. Validate URL (and pin DNS resolution to prevent TOCTOU rebinding)
  let validatedUrl: ValidatedUrl | null = null;
  try {
    validatedUrl = await validateUrl(request.url);
  } catch (err) {
    if (err instanceof UrlValidationError) {
      return makeError(traceId, request.url, err.code, err.message);
    }
    return makeError(traceId, request.url, 'INVALID_URL', errMsg(err));
  }

  request.signal?.throwIfAborted();

  // Cache lookup follows URL validation. No robots.txt preflight is performed.
  request.signal?.throwIfAborted();
  const useCache = shouldUseCache(request);
  let cacheKey: string | null = null;
  if (useCache) {
    cacheKey = buildCacheKey(request);
    try {
      const cached = await getCachedResponse(cacheKey, request.cache?.max_age_s);
      if (cached) {
        logger.info('Cache HIT', { traceId, url: request.url, cacheKey: cacheKey.substring(0, 12) + '...' });
        return {
          trace_id: traceId,
          final_url: cached.finalUrl,
          status_code: cached.statusCode,
          response_headers: cached.responseHeaders,
          html: cached.html,
          retrieval: {
            strategy: cached.strategy as StrategyName,
            rendered: cached.rendered,
            proxy_used: false,
            proxy_type: 'none',
            attempts: 0,
          },
          site_analysis: cached.siteAnalysis,
          cache: {
            status: 'HIT',
            cached_at: cached.createdAt.toISOString(),
            expires_at: cached.expiresAt.toISOString(),
            age_seconds: Math.round((Date.now() - cached.createdAt.getTime()) / 1000),
          },
        } as FetchSuccessResponse;
      }
    } catch (err) {
      logger.warn('Cache lookup error, proceeding without cache', { error: errMsg(err) });
    }
  }


  // 2b. Acquire session (if session_id provided)
  let sessionContext: SessionContext | undefined;
  if (request.session_id) {
    try {
      sessionContext = acquireSession(sessionStoreId!);
      logger.info('Session acquired', {
        traceId,
        sessionId: request.session_id,
        cookieCount: sessionContext.cookies.length,
        referrer: sessionContext.referrer,
        lastStrategy: sessionContext.lastStrategy,
      });
    } catch (err) {
      if (err instanceof SessionLockedError) {
        return makeError(traceId, request.url, 'RATE_LIMITED_RETRY_SCHEDULED',
          `Session "${request.session_id}" is busy. Only one request per session at a time. Retry shortly.`);
      }
      // Other session errors — proceed without session
      logger.warn('Session acquire failed, proceeding without session', {
        sessionId: request.session_id,
        error: errMsg(err),
      });
    }
  }

  try {
    request.signal?.throwIfAborted();
    // 3. Build budget
    const budget = createBudget(request.budgets);

    // 4. Build strategy chain
    // If actions are present, override render mode to 'auto' so rendered strategies are built
    const hasActions = request.actions && request.actions.length > 0;
    const needsBrowser = hasActions || request.render?.headful || request.render?.capture_network || request.render?.wait_for_selector;
    const effectiveRenderMode = (needsBrowser && request.render?.mode === 'never')
      ? 'auto'
      : (request.render?.mode || 'auto');
    if (effectiveRenderMode !== (request.render?.mode || 'auto')) {
      request = { ...request, render: { ...request.render, mode: effectiveRenderMode as any } };
    }
    const proxyFlowKey = JSON.stringify([tenant, request.session_id || traceId]);
    const strategies = buildStrategies(request, proxyFlowKey);
    const renderMode = effectiveRenderMode;
    const hostname = new URL(request.url).hostname;

    // ─── Forced strategy: bypass the entire waterfall ─────────────────────────
    // When request.strategy is set, build ALL strategies (ignoring render mode)
    // and use only the requested one. This bypasses domain/session intelligence,
    // cost tier checks, and circuit breakers for maximum control.
    let filteredStrategies: StrategyDef[];
    let domainIntel: DomainIntel | null = null;

    if (request.strategy) {
      // Build full strategy list without render mode restrictions
      const allRequest = { ...request, render: { ...request.render, mode: 'auto' as const } };
      const allStrategies = buildStrategies(allRequest, proxyFlowKey);
      const forced = allStrategies.find(s => s.name === request.strategy);
      if (!forced) {
        if (sessionContext && request.session_id) releaseSession(sessionStoreId!);
        let reason = `Strategy "${request.strategy}" is unavailable. Check the configured proxy endpoint.`;
        if (request.strategy.startsWith('scrapling_')) {
          if (!scraplingEnabled()) reason = 'Scrapling is disabled. Install the optional Python dependencies and enable SCRAPLING_ENABLED.';
          else if (!supportsScraplingRequest(request)) reason = 'Scrapling supports an initial GET with no custom headers or request body. Form submission through page actions is supported.';
        }
        return makeError(traceId, request.url, 'INVALID_REQUEST', reason);
      }
      if (!forced.rendered && needsBrowser) return makeError(traceId, request.url, 'INVALID_REQUEST', 'Actions, readiness selectors and network capture require a rendered strategy.');
      filteredStrategies = [forced];
      logger.info(`Forced strategy: ${forced.name}`, { traceId, url: request.url });
    } else {
      // Normal waterfall logic
      // If render is forced or actions are present, only use render strategies
      // Actions require a live browser page to execute on
      const needsRenderer = request.method !== 'HEAD' && (renderMode === 'always' || needsBrowser);
      filteredStrategies = needsRenderer
        ? strategies.filter(s => s.rendered)
        : request.method === 'HEAD' ? strategies.filter(s => !s.rendered) : strategies;

      // 4b. Session intelligence — if the session remembers which strategy worked last,
      // prioritize it (the target site expects the same "browser" to return)
      if (sessionContext?.lastStrategy) {
        const sessionStratIdx = filteredStrategies.findIndex(s => s.name === sessionContext!.lastStrategy);
        if (sessionStratIdx > 0) {
          const [sessionStrat] = filteredStrategies.splice(sessionStratIdx, 1);
          filteredStrategies.unshift(sessionStrat);
          logger.info(`Session: prioritizing ${sessionStrat.name} (last working strategy)`);
        }
      }

      // 4c. Domain intelligence — reorder strategies based on historical data
      // (only if session didn't already set a preferred strategy)
      try {
        domainIntel = await getDomainIntel(hostname);
        if (domainIntel.bestStrategy && !sessionContext?.lastStrategy) {
          // Move the known-working strategy to the front (after filtering by cost tier)
          const bestIdx = filteredStrategies.findIndex(s => s.name === domainIntel!.bestStrategy);
          if (bestIdx > 0) {
            const [best] = filteredStrategies.splice(bestIdx, 1);
            filteredStrategies.unshift(best);
            logger.info(`Domain intelligence: prioritizing ${best.name} for ${hostname}`);
          }
        }
        if (domainIntel.failingStrategies.size > 0) {
          logger.debug(`Domain intelligence: ${domainIntel.failingStrategies.size} failing strategies for ${hostname}`, {
            failing: Array.from(domainIntel.failingStrategies),
          });
        }
      } catch {
        // Domain intelligence is best-effort, don't block the request
      }

      // 4d. Auto-throttle: if domain has sustained consecutive complete failures, log warning
      // but still proceed — the failures may have been from proxy/infrastructure issues,
      // and other strategies (especially direct/non-proxy) may succeed.
      if (domainIntel?.siteConfig) {
        const backoffSeconds = getThrottleBackoffSeconds(domainIntel.siteConfig);
        if (backoffSeconds > 0) {
          logger.warn(`Auto-throttle advisory: domain ${hostname} has ${domainIntel.siteConfig.consecutiveFailures} consecutive failures (backoff ${backoffSeconds}s) — proceeding anyway`, {
            traceId, url: request.url,
          });
        }
      }
    }

    // Last-resort selection and one-shot execution must use only strategies
    // this request can afford. Otherwise an excluded proxy can hide the final
    // usable HTTP strategy from the historical-failure fallback.
    if (!request.strategy) {
      filteredStrategies = filteredStrategies.filter(s => costTierAllows(s.costTier, budget.maxCostTier));
    }

    // Replaying an action or target write can repeat an external side effect.
    const replaySafe = ((!request.method || ['GET', 'HEAD'].includes(request.method)) && !request.actions?.length) || canReplaySearch(request);
    if (!replaySafe) filteredStrategies = filteredStrategies.slice(0, 1);

    // 5. Execute strategies in order
    logger.info('Waterfall strategies', {
      traceId, url: request.url,
      strategies: filteredStrategies.map(s => s.name),
      bestStrategy: domainIntel?.bestStrategy || null,
      failingStrategies: domainIntel ? Array.from(domainIntel.failingStrategies) : [],
      selectionMode: request.strategy ? 'forced' : 'automatic',
      renderMode, maxCostTier: budget.maxCostTier, replaySafe,
      hasActions: !!hasActions, hasSession: !!request.session_id,
      challengePolicyBlocks: request.policy?.require_owner_permission_on_challenge === true,
      residentialEligible: filteredStrategies.some(s => s.proxyType === 'residential'),
      remainingMs: Math.max(0, Math.min(budget.maxLatencyMs - budget.elapsed(), (request.deadlineAt ?? Infinity) - Date.now())),
    });
    let lastResult: StrategyResult | null = null;
    let lastStrategy: StrategyDef | null = null;
    let totalAttempts = 0;
    // Track whether the domain-intelligence-prioritized best strategy was tried.
    // If it fails, the intelligence is stale — we reset skip logic so the full waterfall runs.
    const intelBestStrategy = domainIntel?.bestStrategy || null;
    let intelBestFailed = false;

    for (const strategy of filteredStrategies) {
      request.signal?.throwIfAborted();
      if (budget.exceeded()) break;

      const forcedStrategy = !!request.strategy;

      // Ignore historical failures for the final eligible strategy.
      if (!forcedStrategy && !intelBestFailed) {
        const isLastStrategy = strategy === filteredStrategies[filteredStrategies.length - 1];
        if (domainIntel && shouldSkipStrategy(domainIntel, strategy.name) && !isLastStrategy) {
          logger.debug(`Domain intelligence: skipping ${strategy.name} for ${hostname} (historically failing)`);
          continue;
        }
      }

      // Check circuit breaker (skip when strategy is forced or when intel is stale)
      const cbKey = `${hostname}:${strategy.name}`;
      const cb = getCircuitBreaker(cbKey);
      if (!forcedStrategy && !intelBestFailed && cb.isOpen()) {
        logger.debug(`Circuit open for ${cbKey}, skipping strategy`);
        continue;
      }

      lastStrategy = strategy;
      const strategyStart = Date.now();

      // Execute with retry — pass session context and pinned IP to strategy
      const pinnedIp = validatedUrl?.pinnedIp;
      const result = await withRetry(
        async (attempt) => {
          request.signal?.throwIfAborted();
          totalAttempts++;
          const remainingMs = Math.min(budget.maxLatencyMs - budget.elapsed(), (request.deadlineAt ?? Infinity) - Date.now());
          if (remainingMs <= 0) throw new Error('Request deadline exceeded');
          const attemptRequest = capRequestToRemainingBudget(request, remainingMs);
          logger.info('Strategy attempt started', { traceId, strategy: strategy.name,
            proxyType: strategy.proxyType, attempt: totalAttempts, remainingMs });
          const attemptResult = await strategy.execute(attemptRequest, sessionContext, pinnedIp);
          logger.info('Strategy attempt finished', { traceId, strategy: strategy.name,
            proxyType: strategy.proxyType, attempt: totalAttempts, statusCode: attemptResult.statusCode,
            transportSuccess: attemptResult.success, bytes: attemptResult.body?.length || 0 });
          return attemptResult;
        },
        (result, attempt) => {
          if (strategy.proxyType === 'residential' && isProxyAccessDenied(result)) return false;
          if (!replaySafe || request.actions?.length || request.signal?.aborted || budget.exceeded()) return false;
          if (attempt >= config.maxRetries) return false;
          if (looksLikeInteractiveChallenge(result) || result.challengeDetected || result.statusCode === 429 ||
            [401, 403, 407].includes(result.statusCode)) return false;
          if (result.error && isRetryable(result.statusCode, result.error)) return true;
          if (!result.success && result.statusCode >= 500) return true;
          return false;
        },
        { maxRetries: replaySafe && !request.actions?.length ? Math.min(config.maxRetries, 2) : 0,
          signal: request.signal,
          deadlineAt: request.deadlineAt,
          delayForResult: result => parseRetryAfter(result.headers['retry-after']) ?? undefined }
      );

      lastResult = result;
      if (strategy.proxyType === 'residential' && isProxyAccessDenied(result)) {
        return makeError(traceId, request.url, 'ACCESS_DENIED', `Residential proxy tunnel was rejected (${result.error?.match(/Proxy CONNECT failed: (400|403|407)/i)?.[0] || 'HTTP 407'}). The browser could not complete retrieval. This alone does not establish invalid credentials or exhausted quota.`,
          { strategy: strategy.name, rendered: strategy.rendered, proxy_type: strategy.proxyType, attempts: totalAttempts });
      }
      const strategyLatency = Date.now() - strategyStart;

      const challengeDetected = result.challengeDetected === true || looksLikeInteractiveChallenge(result);

      // Update circuit breaker
      if (result.success || (result.statusCode >= 200 && result.statusCode < 500 && result.statusCode !== 429)) {
        cb.recordSuccess();
      } else {
        cb.recordFailure();
      }

      // Record outcome for domain intelligence (async, non-blocking)
      const analysis = analyzeSite(result);
      const isShell = !request.strategy && renderMode === 'auto' && !strategy.rendered && request.method !== 'HEAD' && needsJavaScriptRendering(result);
      if (!request.strategy) recordStrategyOutcome({
        domain: hostname,
        strategy: strategy.name,
        success: isSuccessfulHtml(result, request.method) && !challengeDetected && !isShell,
        challengeDetected,
        statusCode: result.statusCode,
        latencyMs: strategyLatency,
        antibotProvider: analysis.challenge.provider || null,
      }).catch(() => {});  // fire-and-forget

      // If the domain-intelligence-prioritized strategy just failed, mark the
      // intelligence as stale so we don't skip any more strategies this request.
      if (intelBestStrategy && strategy.name === intelBestStrategy && (!isSuccessfulHtml(result, request.method) || challengeDetected)) {
        intelBestFailed = true;
        logger.info(`Domain intelligence stale: ${intelBestStrategy} failed for ${hostname}, running full waterfall`, {
          traceId, url: request.url, statusCode: result.statusCode,
        });
      }

      // Handle 429
      if (result.statusCode === 429) {
        if (sessionContext && request.session_id) releaseSession(sessionStoreId!);
        const retryAfter = parseRetryAfter(result.headers['retry-after']);
        return makeError(traceId, result.finalUrl, 'RATE_LIMITED_RETRY_SCHEDULED',
          `Rate limited. ${retryAfter ? `Retry after ${retryAfter}ms` : 'Retry with backoff.'}`,
          { strategy: strategy.name, rendered: strategy.rendered, proxy_type: strategy.proxyType, attempts: totalAttempts }
        );
      }

      // Handle challenge detection
      if (challengeDetected) {
        const challengeAnalysis = buildSiteAnalysis(analyzeSite(result, {
          strategy: strategy.name, proxyType: strategy.proxyType, attempts: totalAttempts, rendered: strategy.rendered,
        }));

        const code = request.policy?.require_owner_permission_on_challenge ? 'CHALLENGE_DETECTED_POLICY_BLOCK' : 'CHALLENGE_DETECTED';
        return makeError(traceId, result.finalUrl, code,
          'The site requires interactive verification. Retrieval stopped.',
          { strategy: strategy.name, rendered: strategy.rendered, proxy_type: strategy.proxyType, attempts: totalAttempts },
          challengeAnalysis, result.actionResults
        );
      }

      const denial = (result.body?.length ?? 0) <= 10000 && /html|^$/i.test(result.headers['content-type'] || '')
        ? isSoftBlocked(result.body?.toString('utf8', 0, 10000) || '') : null;
      if (denial || [401, 403, 407].includes(result.statusCode)) {
        return makeError(traceId, result.finalUrl, 'ACCESS_DENIED', denial || `Access denied (HTTP ${result.statusCode}).`,
          { strategy: strategy.name, rendered: strategy.rendered, proxy_type: strategy.proxyType, attempts: totalAttempts });
      }

      // A syntactically valid HTML shell is not usable content in automatic mode.
      if (isShell) {
        continue;
      }

      // Success
      if (isSuccessfulHtml(result, request.method)) {
        // Update session with cookies and state from this successful request
        if (sessionContext && request.session_id) {
          updateSession(
            sessionStoreId!,
            result.cookies || [],
            result.finalUrl,
            strategy.name,
            proxyEndpoint(strategy.proxyUrl) || null
          );
        }

        const normalized = normalizeResult(result);
        const responseHeaders: Record<string, string> = {
          content_type: result.headers['content-type'] || 'text/html',
        };

        const analysis = analyzeSite(result, {
          strategy: strategy.name,
          proxyType: strategy.proxyType,
          attempts: totalAttempts,
          rendered: strategy.rendered,
        });
        const response: FetchSuccessResponse = {
          trace_id: traceId,
          final_url: result.finalUrl,
          status_code: result.statusCode,
          response_headers: responseHeaders,
          html: normalized.html,
          retrieval: {
            strategy: strategy.name,
            rendered: strategy.rendered,
            proxy_used: strategy.proxyUsed,
            proxy_type: strategy.proxyType,
            ...(strategy.browserEngine ? { browser_engine: strategy.browserEngine } : {}),
            attempts: totalAttempts,
            timings_ms: result.timings,
          },
          site_analysis: buildSiteAnalysis(analysis),
        };

        // Attach action results if present
        if (result.actionResults) {
          response.actions_result = result.actionResults;
        }

        // Attach network captures if present (XHR/fetch API responses captured during rendering)
        if (result.networkCaptures && result.networkCaptures.length > 0) {
          response.network_captures = result.networkCaptures;
        }

        // Attach session metadata if session is active
        if (request.session_id) {
          const meta = getSessionMeta(sessionStoreId!);
          if (meta) response.session = { ...meta, id: request.session_id };
        }

        // Finish the best-effort write before returning so an immediate repeat can hit it.
        if (useCache && cacheKey && !request.actions?.length) {
          const ttlMs = computeTtlMs(request);
          await storeCachedResponse(cacheKey, request.url, response, ttlMs);
          response.cache = {
            status: 'MISS',
            expires_at: new Date(Date.now() + ttlMs).toISOString(),
          };
        }

        logger.info('Fetch successful', {
          traceId,
          url: request.url,
          strategy: strategy.name,
          statusCode: result.statusCode,
          attempts: totalAttempts,
          totalMs: Date.now() - waterfallStart,
          strategyMs: result.timings.total,
          sessionId: request.session_id || undefined,
          cacheStatus: useCache && !request.actions?.length ? 'MISS' : 'BYPASS',
        });

        // Auto-learn site config (fire-and-forget)
        if (!request.strategy) updateSiteConfigOnSuccess({
          domain: hostname,
          strategy: strategy.name,
          latencyMs: result.timings.total,
          antibotProvider: analysis.challenge.provider || null,
        }).catch(() => {});

        return response;
      }

      // Non-success, non-retryable: continue to next strategy
      logger.debug('Strategy failed, trying next', {
        strategy: strategy.name,
        statusCode: result.statusCode,
        error: result.error,
      });
    }

    // All strategies exhausted — release session lock
    if (sessionContext && request.session_id) releaseSession(sessionStoreId!);

    // Record complete failure for auto-throttle — but only if at least one strategy
    // actually reached the site (not just proxy/infrastructure errors).
    // Proxy connection failures shouldn't inflate the consecutive failure counter.
    const lastError = lastResult?.error || '';
    const isInfraFailure = /ERR_PROXY|ECONNREFUSED|ECONNRESET|ERR_CONNECTION|DNS/i.test(lastError);
    if (!isInfraFailure && !request.strategy && !request.signal?.aborted) {
      recordCompleteFailure(hostname).catch(() => {});
    } else {
      logger.debug('Skipping complete failure recording — last error was infrastructure/proxy', {
        domain: hostname, error: lastError,
      });
    }

    const failAnalysis = lastResult && lastStrategy
      ? buildSiteAnalysis(analyzeSite(lastResult, {
          strategy: lastStrategy.name, proxyType: lastStrategy.proxyType, attempts: totalAttempts, rendered: lastStrategy.rendered,
        }))
      : undefined;
    return makeError(
      traceId,
      lastResult?.finalUrl || request.url,
      'FAILED_WITHIN_BUDGET',
      describeRetrievalFailure(request, lastResult, lastStrategy?.name, totalAttempts, replaySafe),
      lastStrategy
        ? { strategy: lastStrategy.name, rendered: lastStrategy.rendered, proxy_type: lastStrategy.proxyType, attempts: totalAttempts }
        : undefined,
      failAnalysis,
      lastResult?.actionResults
    );
  } finally {
    if (sessionContext && request.session_id) releaseSession(sessionStoreId!);
  }
}

function buildSiteAnalysis(analysis: ReturnType<typeof analyzeSite>): SiteAnalysisResult {
  return {
    difficulty: analysis.difficulty,
    difficulty_score: analysis.difficultyScore,
    antibot_provider: analysis.challenge.provider || null,
    challenge_detected: analysis.challenge.isChallenge,
    challenge_type: analysis.challenge.type || null,
    signals: analysis.challenge.signals,
    factors: analysis.factors,
  };
}

function makeError(
  traceId: string,
  url: string,
  code: FetchErrorResponse['error']['code'],
  message: string,
  retrieval?: Partial<FetchErrorResponse['retrieval']>,
  siteAnalysis?: FetchErrorResponse['site_analysis'],
  actionsResult?: StrategyResult['actionResults']
): FetchErrorResponse {
  logger.warn('Fetch error', { traceId, url, code, message });
  return {
    trace_id: traceId,
    final_url: url,
    error: { code, message: errMsg(message) },
    ...(retrieval ? { retrieval } : {}),
    ...(siteAnalysis ? { site_analysis: siteAnalysis } : {}),
    ...(actionsResult ? { actions_result: actionsResult } : {}),
  };
}

function describeRetrievalFailure(request: FetchRequest, result: StrategyResult | null,
  strategy: StrategyName | undefined, attempts: number, replaySafe: boolean): string {
  const selection = request.strategy
    ? `Forced strategy "${request.strategy}" failed after ${attempts} attempt(s); automatic fallback was disabled.`
    : !replaySafe
      ? `Selected strategy "${strategy || 'none'}" failed after ${attempts} attempt(s); fallback was disabled to avoid replaying page actions or a target write.`
      : `Automatic retrieval failed after ${attempts} attempt(s). Last strategy: ${strategy || 'none'}.`;
  if (result?.error?.startsWith('Main-document navigation failed:')) return `${selection} ${result.error}`;
  const failedAction = result?.actionResults?.steps.find(step => !step.success);
  if (failedAction) {
    const action = request.actions?.[failedAction.step];
    const selector = action && 'selector' in action ? `, selector ${JSON.stringify(action.selector)}` : '';
    return `${selection} Action step ${failedAction.step} (${failedAction.type}${selector}) failed: ${failedAction.error || 'Unknown action failure'}. Check that the action matches the current page.`;
  }
  const status = result?.statusCode ? `Last target HTTP status: ${result.statusCode}.` : 'No target HTTP status was retained.';
  return `${selection} ${status} ${result?.error || 'No acceptable content was returned.'}`;
}
