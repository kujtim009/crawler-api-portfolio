import { getPool } from './database';
import { config } from '../config';
import { logger, errMsg } from '../utils/logger';

export interface RequestLogEntry {
  id: string;
  timestamp: string;
  url: string;
  method: string;
  strategy: string;
  statusCode: number;
  httpStatus: number;
  rendered: boolean;
  attempts: number;
  totalMs: number;
  errorCode?: string;
  errorMessage?: string;
  traceId: string;
  apiKey: string;
  domain?: string;
  siteDifficulty?: string;
  difficultyScore?: number;
  antibotProvider?: string;
  challengeDetected?: boolean;
  cacheStatus?: string;
  proxyType?: string;
}

export async function addRequestLog(entry: RequestLogEntry): Promise<void> {
  let domain: string | null = null;
  try {
    domain = new URL(entry.url).hostname;
  } catch {
    // ignore bad URLs
  }

  try {
    await getPool().query(
      `INSERT INTO request_logs (
        id, trace_id, timestamp, url, method, strategy, status_code, http_status,
        rendered, attempts, total_ms, error_code, error_message, api_key, domain,
        site_difficulty, difficulty_score, antibot_provider, challenge_detected, cache_status, proxy_type
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [
        entry.id,
        entry.traceId,
        entry.timestamp,
        entry.url,
        entry.method,
        entry.strategy,
        entry.statusCode,
        entry.httpStatus,
        entry.rendered,
        entry.attempts,
        entry.totalMs,
        entry.errorCode || null,
        entry.errorMessage || null,
        entry.apiKey,
        domain,
        entry.siteDifficulty || null,
        entry.difficultyScore ?? null,
        entry.antibotProvider || null,
        entry.challengeDetected ?? false,
        entry.cacheStatus || null,
        entry.proxyType || null,
      ]
    );
  } catch (err) {
    logger.error('Failed to insert request log', { error: errMsg(err) });
  }
}

export interface LogFilters {
  domain?: string;
  strategy?: string;
  status?: string;       // 'success', 'error', or a specific HTTP status code
  method?: string;
  errorCode?: string;
  rendered?: boolean;
  search?: string;       // free-text search on URL
  cacheStatus?: string;  // 'HIT', 'MISS', or 'NONE'
}

export async function getRecentLogs(limit = 100, offset = 0, filters: LogFilters = {}): Promise<{ logs: RequestLogEntry[]; total: number }> {
  const conditions: string[] = [];
  const params: any[] = [];
  let paramIdx = 1;

  if (filters.domain) {
    conditions.push(`domain ILIKE $${paramIdx++}`);
    params.push(`%${filters.domain}%`);
  }
  if (filters.strategy) {
    conditions.push(`strategy = $${paramIdx++}`);
    params.push(filters.strategy);
  }
  if (filters.status === 'success') {
    conditions.push(`http_status >= 200 AND http_status < 300`);
  } else if (filters.status === 'error') {
    conditions.push(`(http_status < 200 OR http_status >= 300)`);
  } else if (filters.status) {
    conditions.push(`http_status = $${paramIdx++}`);
    params.push(parseInt(filters.status));
  }
  if (filters.method) {
    conditions.push(`method = $${paramIdx++}`);
    params.push(filters.method);
  }
  if (filters.errorCode) {
    conditions.push(`error_code = $${paramIdx++}`);
    params.push(filters.errorCode);
  }
  if (filters.rendered !== undefined) {
    conditions.push(`rendered = $${paramIdx++}`);
    params.push(filters.rendered);
  }
  if (filters.search) {
    conditions.push(`url ILIKE $${paramIdx++}`);
    params.push(`%${filters.search}%`);
  }
  if (filters.cacheStatus) {
    if (filters.cacheStatus === 'NONE') {
      conditions.push(`cache_status IS NULL`);
    } else {
      conditions.push(`cache_status = $${paramIdx++}`);
      params.push(filters.cacheStatus);
    }
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const countParams = [...params];
  const countResult = await getPool().query(
    `SELECT COUNT(*)::int AS total FROM request_logs ${whereClause}`,
    countParams
  );

  params.push(limit, offset);
  const result = await getPool().query(
    `SELECT id, trace_id, timestamp, url, method, strategy, status_code, http_status,
            rendered, attempts, total_ms, error_code, error_message, api_key, domain,
            site_difficulty, difficulty_score, antibot_provider, challenge_detected, cache_status, proxy_type
     FROM request_logs ${whereClause} ORDER BY timestamp DESC LIMIT $${paramIdx++} OFFSET $${paramIdx++}`,
    params
  );

  const logs = result.rows.map(row => ({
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
    apiKey: row.api_key,
    domain: row.domain,
    siteDifficulty: row.site_difficulty,
    difficultyScore: row.difficulty_score,
    antibotProvider: row.antibot_provider,
    challengeDetected: row.challenge_detected,
    cacheStatus: row.cache_status,
    proxyType: row.proxy_type,
  }));

  return { logs, total: countResult.rows[0]?.total || 0 };
}

export async function getStats(): Promise<{
  totalRequests: number;
  totalSuccess: number;
  totalFailed: number;
  totalChallenges: number;
  totalRateLimited: number;
  totalSsrfBlocked: number;
  successRate: string;
  avgLatency: number;
  cacheHits: number;
  cacheMisses: number;
  strategyUsage: Record<string, number>;
  topDomains: Array<{
    domain: string;
    success: number;
    failed: number;
    count: number;
    avgMs: number;
    successRate: string;
  }>;
}> {
  const db = getPool();

  // Limit stats to the retention window to keep queries fast on large tables
  const retentionDays = config.logRetentionDays;
  const timeFilter = `timestamp >= NOW() - INTERVAL '1 day' * ${retentionDays}`;

  const [countsRes, strategyRes, domainsRes] = await Promise.all([
    db.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE http_status >= 200 AND http_status < 300)::int AS success,
        COUNT(*) FILTER (WHERE http_status < 200 OR http_status >= 300)::int AS failed,
        COUNT(*) FILTER (WHERE error_code IN ('CHALLENGE_DETECTED','CHALLENGE_DETECTED_POLICY_BLOCK'))::int AS challenges,
        COUNT(*) FILTER (WHERE error_code = 'RATE_LIMITED_RETRY_SCHEDULED')::int AS rate_limited,
        COUNT(*) FILTER (WHERE error_code = 'SSRF_BLOCKED')::int AS ssrf_blocked,
        COALESCE(ROUND(AVG(total_ms))::int, 0) AS avg_latency,
        COUNT(*) FILTER (WHERE cache_status = 'HIT')::int AS cache_hits,
        COUNT(*) FILTER (WHERE cache_status = 'MISS')::int AS cache_misses
      FROM request_logs WHERE ${timeFilter}
    `),
    db.query(`
      SELECT strategy, COUNT(*)::int AS count
      FROM request_logs WHERE strategy IS NOT NULL AND ${timeFilter}
      GROUP BY strategy ORDER BY count DESC
    `),
    db.query(`
      SELECT domain,
        COUNT(*)::int AS count,
        COUNT(*) FILTER (WHERE http_status >= 200 AND http_status < 300)::int AS success,
        COUNT(*) FILTER (WHERE http_status < 200 OR http_status >= 300)::int AS failed,
        ROUND(AVG(total_ms))::int AS avg_ms
      FROM request_logs WHERE domain IS NOT NULL AND ${timeFilter}
      GROUP BY domain ORDER BY count DESC LIMIT 20
    `),
  ]);

  const c = countsRes.rows[0] || { total: 0, success: 0, failed: 0, challenges: 0, rate_limited: 0, ssrf_blocked: 0, avg_latency: 0, cache_hits: 0, cache_misses: 0 };

  const strategyUsage: Record<string, number> = {};
  for (const row of strategyRes.rows) {
    strategyUsage[row.strategy] = row.count;
  }

  const topDomains = domainsRes.rows.map(row => ({
    domain: row.domain,
    success: row.success,
    failed: row.failed,
    count: row.count,
    avgMs: row.avg_ms,
    successRate: row.count > 0 ? ((row.success / row.count) * 100).toFixed(1) : '0',
  }));

  return {
    totalRequests: c.total,
    totalSuccess: c.success,
    totalFailed: c.failed,
    totalChallenges: c.challenges,
    totalRateLimited: c.rate_limited,
    totalSsrfBlocked: c.ssrf_blocked,
    successRate: c.total > 0 ? ((c.success / c.total) * 100).toFixed(1) : '0',
    avgLatency: c.avg_latency || 0,
    cacheHits: c.cache_hits || 0,
    cacheMisses: c.cache_misses || 0,
    strategyUsage,
    topDomains,
  };
}

export async function clearLogs(): Promise<void> {
  await getPool().query('TRUNCATE request_logs');
}

// ─── Log Retention Cleanup ────────────────────────────────────────────────────

let retentionTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Delete request_logs older than the configured retention period.
 * Also prunes stale domain_intelligence records.
 * Runs in batches to avoid long-running transactions that block the table.
 */
async function runRetentionCleanup(): Promise<void> {
  const db = getPool();

  // 1. Prune old request_logs
  try {
    const result = await db.query(
      `DELETE FROM request_logs WHERE timestamp < NOW() - INTERVAL '1 day' * $1`,
      [config.logRetentionDays]
    );
    const deleted = result.rowCount || 0;
    if (deleted > 0) {
      logger.info(`Log retention: deleted ${deleted} request_logs older than ${config.logRetentionDays} days`);
    }
  } catch (err) {
    logger.error('Log retention cleanup failed', { error: errMsg(err) });
  }

  // 2. Prune stale domain_intelligence records (Fix #15)
  try {
    const result = await db.query(
      `DELETE FROM domain_intelligence WHERE updated_at < NOW() - INTERVAL '1 day' * $1`,
      [config.domainIntelRetentionDays]
    );
    const deleted = result.rowCount || 0;
    if (deleted > 0) {
      logger.info(`Domain intel retention: pruned ${deleted} records older than ${config.domainIntelRetentionDays} days`);
    }
  } catch (err) {
    // domain_intelligence table may not exist yet — silently ignore
    if (!(err as any)?.message?.includes('does not exist')) {
      logger.error('Domain intel retention cleanup failed', { error: errMsg(err) });
    }
  }
}

export function startRetentionCleanup(): void {
  // Run once shortly after startup (30s delay to let DB initialize)
  setTimeout(() => {
    runRetentionCleanup().catch(() => {});
  }, 30000);

  // Then run periodically
  retentionTimer = setInterval(() => {
    runRetentionCleanup().catch(() => {});
  }, config.retentionCheckIntervalMs);

  logger.info('Log retention cleanup scheduled', {
    logRetentionDays: config.logRetentionDays,
    domainIntelRetentionDays: config.domainIntelRetentionDays,
    intervalMs: config.retentionCheckIntervalMs,
  });
}

export function stopRetentionCleanup(): void {
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }
}
