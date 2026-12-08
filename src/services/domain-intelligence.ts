import { DomainRequestStats, domainRequestStatsColumns, mapDomainRequestStats } from './domain-request-stats';
import { Pool } from 'pg';
import { getPool } from './database';
import { logger, errMsg } from '../utils/logger';
import { StrategyName } from '../types';

/**
 * Domain Intelligence Service
 *
 * Tracks per-domain strategy outcomes in PostgreSQL so the orchestrator can:
 * 1. Skip strategies that consistently fail for a domain
 * 2. Prioritize reliable, fast strategies with lower resource costs
 * 3. Avoid wasting resources on approaches that won't work
 *
 * Each record stores: domain, strategy, success/fail counts, last outcome,
 * antibot provider detected, and average latency.
 */

export interface DomainStrategyRecord {
  domain: string;
  strategy: StrategyName;
  success_count: number;
  fail_count: number;
  challenge_count: number;
  last_success_at: Date | null;
  last_fail_at: Date | null;
  last_status_code: number | null;
  avg_latency_ms: number;
  antibot_provider: string | null;
  updated_at: Date;
}

/**
 * Auto-learned site configuration profile.
 * Populated by observing strategy outcomes over time.
 */
export interface SiteConfig {
  /** Minimum strategy tier that has ever succeeded (skip cheaper tiers) */
  minSuccessfulTier: number | null;
  /** Whether this domain always requires browser rendering */
  requiresRender: boolean;
  /** Whether residential proxy is needed (datacenter always fails) */
  requiresResidentialProxy: boolean;
  /** Known antibot provider for targeted handling */
  antibotProvider: string | null;
  /** Average successful latency — helps set realistic timeouts */
  avgSuccessLatencyMs: number | null;
  /** Consecutive all-strategy failure count (for auto-throttle) */
  consecutiveFailures: number;
  /** Timestamp of last complete failure (all strategies exhausted) */
  lastCompleteFailureAt: string | null;
  /** Last updated */
  updatedAt: string;
}

export interface DomainIntel {
  domain: string;
  /** Best recent strategy by reliability, latency and resource cost, if any */
  bestStrategy: StrategyName | null;
  /** Strategies that have >70% failure rate (at least 3 attempts) */
  failingStrategies: Set<StrategyName>;
  /** All strategy records for this domain */
  records: DomainStrategyRecord[];
  /** Known antibot provider (e.g. cloudflare, akamai) */
  antibotProvider: string | null;
  /** Whether challenges have been detected on this domain */
  challengesDetected: boolean;
  /** Auto-learned site configuration, if available */
  siteConfig: SiteConfig | null;
}

// In-memory cache with TTL to avoid hitting DB on every request
const intelCache: Map<string, { data: DomainIntel; fetchedAt: number }> = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Initialize the domain_intelligence table.
 * Called during app startup alongside other DB migrations.
 */
export async function initDomainIntelligence(): Promise<void> {
  const db = getPool();

  await db.query(`
    CREATE TABLE IF NOT EXISTS domain_intelligence (
      domain TEXT NOT NULL,
      strategy TEXT NOT NULL,
      success_count INTEGER NOT NULL DEFAULT 0,
      fail_count INTEGER NOT NULL DEFAULT 0,
      challenge_count INTEGER NOT NULL DEFAULT 0,
      last_success_at TIMESTAMPTZ,
      last_fail_at TIMESTAMPTZ,
      last_status_code INTEGER,
      avg_latency_ms REAL NOT NULL DEFAULT 0,
      antibot_provider TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (domain, strategy)
    )
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_domain_intel_domain ON domain_intelligence (domain)
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_domain_intel_updated ON domain_intelligence (updated_at DESC)
  `);

  // Site config table for auto-learned domain profiles
  await db.query(`
    CREATE TABLE IF NOT EXISTS domain_site_config (
      domain TEXT PRIMARY KEY,
      min_successful_tier INTEGER,
      requires_render BOOLEAN NOT NULL DEFAULT FALSE,
      requires_residential_proxy BOOLEAN NOT NULL DEFAULT FALSE,
      antibot_provider TEXT,
      avg_success_latency_ms REAL,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_complete_failure_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  logger.info('Domain intelligence table initialized');
}

/**
 * Record the outcome of a strategy attempt for a domain.
 */
export async function recordStrategyOutcome(params: {
  domain: string;
  strategy: StrategyName;
  success: boolean;
  challengeDetected: boolean;
  statusCode: number;
  latencyMs: number;
  antibotProvider?: string | null;
}): Promise<void> {
  const { domain, strategy, success, challengeDetected, statusCode, latencyMs, antibotProvider } = params;

  try {
    const db = getPool();

    await db.query(`
      INSERT INTO domain_intelligence (
        domain, strategy, success_count, fail_count, challenge_count,
        last_success_at, last_fail_at, last_status_code, avg_latency_ms,
        antibot_provider, updated_at
      ) VALUES (
        $1, $2,
        $3, $4, $5,
        $6, $7, $8, $9,
        $10, NOW()
      )
      ON CONFLICT (domain, strategy) DO UPDATE SET
        success_count = domain_intelligence.success_count + $3,
        fail_count = domain_intelligence.fail_count + $4,
        challenge_count = domain_intelligence.challenge_count + $5,
        last_success_at = COALESCE($6, domain_intelligence.last_success_at),
        last_fail_at = COALESCE($7, domain_intelligence.last_fail_at),
        last_status_code = $8,
        avg_latency_ms = (domain_intelligence.avg_latency_ms * (domain_intelligence.success_count + domain_intelligence.fail_count) + $9)
          / (domain_intelligence.success_count + domain_intelligence.fail_count + 1),
        antibot_provider = COALESCE($10, domain_intelligence.antibot_provider),
        updated_at = NOW()
    `, [
      domain,
      strategy,
      success ? 1 : 0,
      success ? 0 : 1,
      challengeDetected ? 1 : 0,
      success ? new Date() : null,
      success ? null : new Date(),
      statusCode,
      latencyMs,
      antibotProvider || null,
    ]);

    // Invalidate cache for this domain
    intelCache.delete(domain);
  } catch (err) {
    logger.error('Failed to record strategy outcome', {
      domain,
      strategy,
      error: errMsg(err),
    });
  }
}

/**
 * Get domain intelligence for a given domain.
 * Returns cached data if available and fresh; otherwise queries DB.
 */
export async function getDomainIntel(domain: string): Promise<DomainIntel> {
  // Check cache
  const cached = intelCache.get(domain);
  if (cached && (Date.now() - cached.fetchedAt) < CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    const db = getPool();
    const result = await db.query<DomainStrategyRecord>(
      `SELECT * FROM domain_intelligence WHERE domain = $1 ORDER BY updated_at DESC`,
      [domain]
    );

    const records = result.rows;

    // Load site config in parallel
    const siteConfig = await fetchSiteConfig(db, domain);

    if (records.length === 0) {
      const empty: DomainIntel = {
        domain,
        bestStrategy: null,
        failingStrategies: new Set(),
        records: [],
        antibotProvider: null,
        challengesDetected: false,
        siteConfig,
      };
      intelCache.set(domain, { data: empty, fetchedAt: Date.now() });
      return empty;
    }

    // Rank recent successes by reliability, latency and resource cost
    // A strategy is only "best" if:
    // (a) it has a recent success, AND
    // (b) it's NOT in the failing set (>70% fail rate), AND
    // (c) its last success is more recent than its last failure (not stale)
    let bestStrategy: StrategyName | null = null;
    let bestScore = Infinity;

    const failingStrategies = new Set<StrategyName>();
    let antibotProvider: string | null = null;
    let challengesDetected = false;

    // First pass: identify failing strategies
    for (const record of records) {
      const totalAttempts = record.success_count + record.fail_count;
      const failRate = totalAttempts > 0 ? record.fail_count / totalAttempts : 0;

      // A success updates updated_at too: it must not reactivate old failures.
      // Suppress only recent failures that have not been followed by recovery.
      const lastFailure = record.last_fail_at ? new Date(record.last_fail_at).getTime() : NaN;
      const lastSuccess = record.last_success_at ? new Date(record.last_success_at).getTime() : -Infinity;
      if (totalAttempts >= 3 && failRate > 0.7
        && Date.now() - lastFailure < 24 * 60 * 60 * 1000 && lastFailure > lastSuccess) {
        failingStrategies.add(record.strategy);
      }

      if (record.antibot_provider) {
        antibotProvider = record.antibot_provider;
      }
      if (record.challenge_count > 0) {
        challengesDetected = true;
      }
    }

    // Second pass: find best strategy (excluding failing ones)
    for (const record of records) {
      if (!record.last_success_at) continue;

      // Skip strategies that are now in the failing set
      if (failingStrategies.has(record.strategy)) continue;

      // Staleness check: if last failure is MORE RECENT than last success,
      // this strategy has started failing and shouldn't be prioritized
      if (record.last_fail_at) {
        const lastSuccess = new Date(record.last_success_at);
        const lastFail = new Date(record.last_fail_at);
        if (lastFail > lastSuccess) continue;
      }

      const successAt = new Date(record.last_success_at);
      // Expire old evidence and prefer reliable, inexpensive, fast successes.
      if (Date.now() - successAt.getTime() > 7 * 24 * 60 * 60 * 1000) continue;
      const score = strategyScore(record);
      if (score < bestScore) {
        bestScore = score;
        bestStrategy = record.strategy;
      }
    }

    const intel: DomainIntel = {
      domain,
      bestStrategy,
      failingStrategies,
      records,
      antibotProvider,
      challengesDetected,
      siteConfig,
    };

    intelCache.set(domain, { data: intel, fetchedAt: Date.now() });
    return intel;
  } catch (err) {
    logger.error('Failed to fetch domain intelligence', {
      domain,
      error: errMsg(err),
    });

    return {
      domain,
      bestStrategy: null,
      failingStrategies: new Set(),
      records: [],
      antibotProvider: null,
      challengesDetected: false,
      siteConfig: null,
    };
  }
}

/**
 * Check if a strategy should be skipped for a domain based on historical data.
 */
export function shouldSkipStrategy(intel: DomainIntel, strategy: StrategyName): boolean {
  return intel.failingStrategies.has(strategy);
}

/**
 * Get the recommended starting strategy for a domain.
 * If we have intelligence showing a working strategy, return it.
 * Returns null if no recommendation (use default waterfall).
 */
export function getRecommendedStrategy(intel: DomainIntel): StrategyName | null {
  return intel.bestStrategy;
}

/**
 * Clear intelligence for a specific domain (useful for testing / manual reset).
 */
export async function clearDomainIntel(domain: string): Promise<void> {
  try {
    const db = getPool();
    await db.query(`DELETE FROM domain_intelligence WHERE domain = $1`, [domain]);
    await db.query(`DELETE FROM domain_site_config WHERE domain = $1`, [domain]);
    intelCache.delete(domain);
    logger.info(`Domain intelligence cleared for ${domain}`);
  } catch (err) {
    logger.error('Failed to clear domain intelligence', {
      domain,
      error: errMsg(err),
    });
  }
}

// ---------------------------------------------------------------------------
// Site Config — auto-learned domain profiles
// ---------------------------------------------------------------------------

/** Maps strategy names to numeric tiers (lower = cheaper/faster) */
const STRATEGY_TIER_MAP: Record<string, number> = {
  http_fetch: 1,
  http_fetch_dc_proxy: 2,
  render_fetch: 3,
  render_fetch_dc_proxy: 4,
  render_fetch_res_proxy: 5,
  headful_render: 9,
  headful_render_res_proxy: 11,
  scrapling_render_res_proxy: 18,
  scrapling_headful_res_proxy: 19,
  playwright_chromium: 13,
  playwright_chromium_dc_proxy: 14,
  playwright_chromium_res_proxy: 15,
  playwright_firefox: 16,
  playwright_firefox_res_proxy: 17,
};

/** Strategies that use browser rendering */
const RENDER_STRATEGIES = new Set([
  'render_fetch',
  'render_fetch_dc_proxy',
  'render_fetch_res_proxy',
  'headful_render',
  'headful_render_res_proxy',
  'scrapling_render_res_proxy',
  'scrapling_headful_res_proxy',
  'playwright_chromium', 'playwright_chromium_dc_proxy', 'playwright_chromium_res_proxy',
  'playwright_firefox', 'playwright_firefox_res_proxy',
]);

/** Strategies that use residential proxy */
const RESIDENTIAL_STRATEGIES = new Set([
  'render_fetch_res_proxy',
  'headful_render_res_proxy',
  'scrapling_render_res_proxy',
  'scrapling_headful_res_proxy',
  'playwright_chromium_res_proxy', 'playwright_firefox_res_proxy',
]);

async function fetchSiteConfig(db: Pool, domain: string): Promise<SiteConfig | null> {
  try {
    const result = await db.query(
      `SELECT * FROM domain_site_config WHERE domain = $1`,
      [domain]
    );
    if (result.rows.length === 0) return null;
    const row = result.rows[0];
    return {
      minSuccessfulTier: row.min_successful_tier,
      requiresRender: row.requires_render,
      requiresResidentialProxy: row.requires_residential_proxy,
      antibotProvider: row.antibot_provider,
      avgSuccessLatencyMs: row.avg_success_latency_ms,
      consecutiveFailures: row.consecutive_failures,
      lastCompleteFailureAt: row.last_complete_failure_at?.toISOString() || null,
      updatedAt: row.updated_at.toISOString(),
    };
  } catch {
    return null;
  }
}

/**
 * Update site config after a successful strategy execution.
 * Auto-learns: minimum tier, render requirement, residential requirement.
 */
export async function updateSiteConfigOnSuccess(params: {
  domain: string;
  strategy: StrategyName;
  latencyMs: number;
  antibotProvider?: string | null;
}): Promise<void> {
  const { domain, strategy, latencyMs, antibotProvider } = params;
  const tier = STRATEGY_TIER_MAP[strategy] ?? 99;
  const isRender = RENDER_STRATEGIES.has(strategy);
  const isResidential = RESIDENTIAL_STRATEGIES.has(strategy);

  try {
    const db = getPool();
    await db.query(`
      INSERT INTO domain_site_config (
        domain, min_successful_tier, requires_render, requires_residential_proxy,
        antibot_provider, avg_success_latency_ms, consecutive_failures, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, 0, NOW())
      ON CONFLICT (domain) DO UPDATE SET
        min_successful_tier = LEAST(domain_site_config.min_successful_tier, $2),
        requires_render = CASE
          WHEN domain_site_config.min_successful_tier IS NULL THEN $3
          WHEN $2 <= domain_site_config.min_successful_tier THEN $3
          ELSE domain_site_config.requires_render
        END,
        requires_residential_proxy = CASE
          WHEN domain_site_config.min_successful_tier IS NULL THEN $4
          WHEN $2 <= domain_site_config.min_successful_tier THEN $4
          ELSE domain_site_config.requires_residential_proxy
        END,
        antibot_provider = COALESCE($5, domain_site_config.antibot_provider),
        avg_success_latency_ms = CASE
          WHEN domain_site_config.avg_success_latency_ms IS NULL THEN $6
          ELSE (domain_site_config.avg_success_latency_ms * 0.7 + $6 * 0.3)
        END,
        consecutive_failures = 0,
        updated_at = NOW()
    `, [domain, tier, isRender, isResidential, antibotProvider || null, latencyMs]);

    intelCache.delete(domain);
  } catch (err) {
    logger.error('Failed to update site config on success', { domain, error: errMsg(err) });
  }
}

/**
 * Record that all strategies were exhausted for a domain (complete failure).
 * Increments consecutive failure counter for auto-throttle.
 */
export async function recordCompleteFailure(domain: string): Promise<void> {
  try {
    const db = getPool();
    await db.query(`
      INSERT INTO domain_site_config (domain, consecutive_failures, last_complete_failure_at, updated_at)
      VALUES ($1, 1, NOW(), NOW())
      ON CONFLICT (domain) DO UPDATE SET
        consecutive_failures = domain_site_config.consecutive_failures + 1,
        last_complete_failure_at = NOW(),
        updated_at = NOW()
    `, [domain]);

    intelCache.delete(domain);
  } catch (err) {
    logger.error('Failed to record complete failure', { domain, error: errMsg(err) });
  }
}

/**
 * Check if a domain should be auto-throttled due to sustained failures.
 * Returns the number of seconds to back off, or 0 if no throttle needed.
 */
export function getThrottleBackoffSeconds(siteConfig: SiteConfig | null): number {
  if (!siteConfig || siteConfig.consecutiveFailures < 3) return 0;

  // Exponential backoff: 30s, 60s, 120s, 240s... capped at 600s (10min)
  const backoffS = Math.min(30 * Math.pow(2, siteConfig.consecutiveFailures - 3), 600);

  // Only throttle if last failure was recent enough
  if (siteConfig.lastCompleteFailureAt) {
    const elapsed = Date.now() - new Date(siteConfig.lastCompleteFailureAt).getTime();
    if (elapsed < backoffS * 1000) {
      return Math.ceil((backoffS * 1000 - elapsed) / 1000);
    }
  }

  return 0;
}

/** Get the numeric tier for a strategy name */
export function getStrategyTier(strategy: StrategyName): number {
  return STRATEGY_TIER_MAP[strategy] ?? 99;
}

// ---------------------------------------------------------------------------
// Dashboard query functions
// ---------------------------------------------------------------------------

export interface DomainSummary {
  domain: string;
  requestStats: DomainRequestStats;
  totalAttempts: number;
  totalSuccess: number;
  totalFail: number;
  totalChallenges: number;
  successRate: number;
  avgLatencyMs: number;
  bestStrategy: string | null;
  antibotProvider: string | null;
  strategiesUsed: number;
  lastActivity: string;
}

/**
 * Get a summary of all tracked domains for the dashboard list view.
 */
export async function getAllDomainSummaries(search?: string, limit = 50, offset = 0): Promise<{ domains: DomainSummary[]; total: number }> {
  try {
    const db = getPool();
    const searchParam = search ? `%${search}%` : null;
    // Request logs include cached, forced-strategy and early-rejected requests that
    // never train intelligence. They must still appear in the domain directory.
    const directory = `WITH seen AS (
      SELECT domain, MAX(timestamp) AS last_activity FROM request_logs WHERE domain IS NOT NULL GROUP BY domain
      UNION ALL SELECT domain, MAX(updated_at) FROM domain_intelligence GROUP BY domain
    ), directory AS (SELECT domain,MAX(last_activity) AS last_activity FROM seen
      WHERE ($1::text IS NULL OR domain ILIKE $1) GROUP BY domain)`;
    const [dataRes, countRes] = await Promise.all([
      db.query(`${directory}
        SELECT page.domain,page.last_activity,intel.*,requests.*,best.strategy AS best_strategy
        FROM (SELECT * FROM directory ORDER BY last_activity DESC,domain ASC LIMIT $2 OFFSET $3) page
        LEFT JOIN LATERAL (
          SELECT SUM(success_count)::int AS total_success, SUM(fail_count)::int AS total_fail,
            SUM(success_count+fail_count)::int AS total_attempts,SUM(challenge_count)::int AS total_challenges,
            ROUND(AVG(avg_latency_ms))::int AS avg_latency_ms,COUNT(DISTINCT strategy)::int AS strategies_used,
            MAX(antibot_provider) AS antibot_provider
          FROM domain_intelligence WHERE domain=page.domain
        ) intel ON true
        LEFT JOIN LATERAL (
          SELECT ${domainRequestStatsColumns} FROM request_logs WHERE domain=page.domain
        ) requests ON true
        LEFT JOIN LATERAL (
          SELECT strategy FROM domain_intelligence WHERE domain=page.domain AND last_success_at IS NOT NULL
          ORDER BY last_success_at DESC,strategy LIMIT 1
        ) best ON true ORDER BY page.last_activity DESC,page.domain ASC`, [searchParam,limit,offset]),
      db.query(`${directory} SELECT count(*)::int AS total FROM directory`, [searchParam]),
    ]);

    const domains: DomainSummary[] = dataRes.rows.map(row => {
      const totalAttempts = row.total_attempts || 0;
      const totalSuccess = row.total_success || 0;
      return {
        domain: row.domain,
        requestStats: mapDomainRequestStats(row),
        totalAttempts,
        totalSuccess,
        totalFail: row.total_fail || 0,
        totalChallenges: row.total_challenges || 0,
        successRate: totalAttempts > 0 ? Math.round((totalSuccess / totalAttempts) * 100) : 0,
        avgLatencyMs: row.avg_latency_ms || 0,
        bestStrategy: row.best_strategy || null,
        antibotProvider: row.antibot_provider || null,
        strategiesUsed: row.strategies_used || 0,
        lastActivity: row.last_activity,
      };
    });

    return { domains, total: countRes.rows[0]?.total || 0 };
  } catch (err) {
    logger.error('Failed to get domain summaries', { error: errMsg(err) });
    throw err;
  }
}

export interface DomainDetailStrategy {
  strategy: string;
  successCount: number;
  failCount: number;
  challengeCount: number;
  totalAttempts: number;
  successRate: number;
  avgLatencyMs: number;
  lastSuccessAt: string | null;
  lastFailAt: string | null;
  lastStatusCode: number | null;
  antibotProvider: string | null;
  updatedAt: string;
}

export interface DomainDetail {
  domain: string;
  strategies: DomainDetailStrategy[];
  bestStrategy: string | null;
  antibotProvider: string | null;
  challengesDetected: boolean;
  totalAttempts: number;
  totalSuccess: number;
  totalFail: number;
  totalChallenges: number;
  successRate: number;
  avgLatencyMs: number;
  firstSeen: string | null;
  lastSeen: string | null;
}

/**
 * Get full detail for a single domain including all strategy records.
 */
export async function getDomainDetail(domain: string): Promise<DomainDetail | null> {
  try {
    const db = getPool();
    const result = await db.query<DomainStrategyRecord>(
      `SELECT * FROM domain_intelligence WHERE domain = $1 ORDER BY (success_count + fail_count) DESC`,
      [domain]
    );

    if (result.rows.length === 0) return null;

    let totalSuccess = 0;
    let totalFail = 0;
    let totalChallenges = 0;
    let latencySum = 0;
    let latencyCount = 0;
    let bestStrategy: string | null = null;
    let bestSuccessAt: Date | null = null;
    let antibotProvider: string | null = null;
    let challengesDetected = false;
    let firstSeen: Date | null = null;
    let lastSeen: Date | null = null;

    const strategies: DomainDetailStrategy[] = result.rows.map(row => {
      const sc = row.success_count;
      const fc = row.fail_count;
      const total = sc + fc;

      totalSuccess += sc;
      totalFail += fc;
      totalChallenges += row.challenge_count;

      if (total > 0) {
        latencySum += row.avg_latency_ms * total;
        latencyCount += total;
      }

      if (row.last_success_at) {
        const d = new Date(row.last_success_at);
        if (!bestSuccessAt || d > bestSuccessAt) {
          bestSuccessAt = d;
          bestStrategy = row.strategy;
        }
      }

      if (row.antibot_provider) antibotProvider = row.antibot_provider;
      if (row.challenge_count > 0) challengesDetected = true;

      const updated = new Date(row.updated_at);
      if (!firstSeen || updated < firstSeen) firstSeen = updated;
      if (!lastSeen || updated > lastSeen) lastSeen = updated;

      return {
        strategy: row.strategy,
        successCount: sc,
        failCount: fc,
        challengeCount: row.challenge_count,
        totalAttempts: total,
        successRate: total > 0 ? Math.round((sc / total) * 100) : 0,
        avgLatencyMs: Math.round(row.avg_latency_ms),
        lastSuccessAt: row.last_success_at ? new Date(row.last_success_at).toISOString() : null,
        lastFailAt: row.last_fail_at ? new Date(row.last_fail_at).toISOString() : null,
        lastStatusCode: row.last_status_code,
        antibotProvider: row.antibot_provider,
        updatedAt: new Date(row.updated_at).toISOString(),
      };
    });

    const totalAttempts = totalSuccess + totalFail;

    return {
      domain,
      strategies,
      bestStrategy,
      antibotProvider,
      challengesDetected,
      totalAttempts,
      totalSuccess,
      totalFail,
      totalChallenges,
      successRate: totalAttempts > 0 ? Math.round((totalSuccess / totalAttempts) * 100) : 0,
      avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0,
      firstSeen: firstSeen ? (firstSeen as Date).toISOString() : null,
      lastSeen: lastSeen ? (lastSeen as Date).toISOString() : null,
    };
  } catch (err) {
    logger.error('Failed to get domain detail', { domain, error: errMsg(err) });
    return null;
  }
}

/**
 * Get request logs for a specific domain (from request_logs table).
 */
export async function getDomainRequestLogs(domain: string, limit = 50, offset = 0): Promise<any[]> {
  try {
    const db = getPool();
    const result = await db.query(`
      SELECT id, trace_id, timestamp, url, method, strategy, status_code, http_status,
             rendered, attempts, total_ms, error_code, error_message,
             site_difficulty, difficulty_score, antibot_provider, challenge_detected, cache_status, proxy_type
      FROM request_logs
      WHERE domain = $1
      ORDER BY timestamp DESC
      LIMIT $2 OFFSET $3
    `, [domain, limit, offset]);

    return result.rows.map(row => ({
      id: row.id,
      traceId: row.trace_id,
      timestamp: row.timestamp,
      url: row.url,
      method: row.method,
      strategy: row.strategy,
      statusCode: row.status_code,
      httpStatus: row.http_status,
      rendered: row.rendered,
      attempts: row.attempts,
      totalMs: row.total_ms,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      siteDifficulty: row.site_difficulty,
      difficultyScore: row.difficulty_score,
      antibotProvider: row.antibot_provider,
      challengeDetected: row.challenge_detected,
      cacheStatus: row.cache_status,
      proxyType: row.proxy_type,
    }));
  } catch (err) {
    logger.error('Failed to get domain request logs', { domain, error: errMsg(err) });
    return [];
  }
}

/** Expected latency with a residential/browser resource penalty and Bayesian reliability. */
export function strategyScore(record: DomainStrategyRecord): number {
  const reliability = (record.success_count + 1) / (record.success_count + record.fail_count + 2);
  const cost = record.strategy.includes('_res_proxy') ? 5000 : record.strategy.includes('_dc_proxy') ? 500 : 0;
  const render = record.strategy.startsWith('http_') ? 0 : 1000;
  return (Math.max(1, record.avg_latency_ms) + cost + render) / reliability;
}
