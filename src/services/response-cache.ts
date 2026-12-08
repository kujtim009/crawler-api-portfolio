import crypto from 'crypto';
import { FetchRequest, FetchSuccessResponse, SiteAnalysisResult } from '../types';
import { config } from '../config';
import { getPool } from './database';
import { logger, errMsg } from '../utils/logger';

// ---------------------------------------------------------------------------
// Cache key generation
// ---------------------------------------------------------------------------

/**
 * Build a deterministic cache key from the request parameters that affect
 * the content of the response. Parameters that only affect *how* we fetch
 * (budgets, policy, session) are excluded.
 */
export function buildCacheKey(request: FetchRequest): string {
  const parts: string[] = [
    request.url,
    request.method || 'GET',
    request.render?.mode || 'auto',
    request.geo?.country || '',
  ];

  // Include sorted custom headers in the fingerprint
  if (request.headers && Object.keys(request.headers).length > 0) {
    const sorted = Object.entries(request.headers)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k.toLowerCase()}=${v}`)
      .join('&');
    parts.push(sorted);
  }

  const raw = parts.join('|');
  return crypto.createHash('sha256').update(raw).digest('hex');
}

// ---------------------------------------------------------------------------
// Cache entry interface
// ---------------------------------------------------------------------------

export interface CacheEntry {
  cacheKey: string;
  url: string;
  finalUrl: string;
  statusCode: number;
  responseHeaders: Record<string, string>;
  html: string;
  strategy: string;
  rendered: boolean;
  siteAnalysis: SiteAnalysisResult;
  createdAt: Date;
  expiresAt: Date;
  hitCount: number;
}

// ---------------------------------------------------------------------------
// Determine if caching should be used for this request
// ---------------------------------------------------------------------------

export function shouldUseCache(request: FetchRequest): boolean {
  // Global kill switch
  if (!config.cacheEnabled) return false;

  // Non-GET methods are non-idempotent — never cache
  if (request.method && request.method !== 'GET') return false;

  // Session requests bypass cache (cookies/state make caching meaningless)
  if (request.session_id) return false;

  // These requests require execution, not a previously stored document.
  if (request.actions?.length || request.strategy || request.render?.headful || request.render?.capture_network || request.render?.wait_for_selector) return false;
  if (request.cache?.max_age_s === 0) return false;

  // Explicit opt-out
  if (request.cache?.enabled === false) return false;

  return true;
}

/**
 * Compute the TTL in milliseconds for this request.
 * Uses client-provided max_age_s (clamped to server max) or server default.
 */
export function computeTtlMs(request: FetchRequest): number {
  const maxTtl = config.cacheMaxTtlMs;
  const defaultTtl = config.cacheDefaultTtlMs;

  if (request.cache?.max_age_s !== undefined) {
    const requestedMs = request.cache.max_age_s * 1000;
    return Math.min(requestedMs, maxTtl);
  }

  return Math.min(defaultTtl, maxTtl);
}

// ---------------------------------------------------------------------------
// Cache lookup
// ---------------------------------------------------------------------------

export async function getCachedResponse(cacheKey: string, maxAgeSeconds?: number): Promise<CacheEntry | null> {
  try {
    const db = getPool();
    const result = await db.query(
      `SELECT cache_key, url, final_url, status_code, response_headers, html,
              strategy, rendered, site_analysis, created_at, expires_at, hit_count
       FROM response_cache
       WHERE cache_key = $1 AND expires_at > NOW()
         AND ($2::double precision IS NULL OR created_at >= NOW() - $2 * INTERVAL '1 second')`,
      [cacheKey, maxAgeSeconds ?? null]
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0];

    // Bump hit count (fire-and-forget)
    db.query(
      `UPDATE response_cache SET hit_count = hit_count + 1 WHERE cache_key = $1`,
      [cacheKey]
    ).catch(() => {});

    return {
      cacheKey: row.cache_key,
      url: row.url,
      finalUrl: row.final_url,
      statusCode: row.status_code,
      responseHeaders: row.response_headers || {},
      html: row.html,
      strategy: row.strategy,
      rendered: row.rendered,
      siteAnalysis: row.site_analysis,
      createdAt: new Date(row.created_at),
      expiresAt: new Date(row.expires_at),
      hitCount: row.hit_count + 1,
    };
  } catch (err) {
    logger.warn('Cache lookup failed, proceeding without cache', { error: errMsg(err) });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Cache store
// ---------------------------------------------------------------------------

export async function storeCachedResponse(
  cacheKey: string,
  originalUrl: string,
  response: FetchSuccessResponse,
  ttlMs: number
): Promise<void> {
  try {
    const db = getPool();
    const expiresAt = new Date(Date.now() + ttlMs);

    await db.query(
      `INSERT INTO response_cache
        (cache_key, url, final_url, status_code, response_headers, html,
         strategy, rendered, site_analysis, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (cache_key) DO UPDATE SET
         final_url = EXCLUDED.final_url,
         status_code = EXCLUDED.status_code,
         response_headers = EXCLUDED.response_headers,
         html = EXCLUDED.html,
         strategy = EXCLUDED.strategy,
         rendered = EXCLUDED.rendered,
         site_analysis = EXCLUDED.site_analysis,
         created_at = NOW(),
         expires_at = EXCLUDED.expires_at,
         hit_count = 0`,
      [
        cacheKey,
        originalUrl,
        response.final_url,
        response.status_code,
        JSON.stringify(response.response_headers),
        response.html,
        response.retrieval.strategy,
        response.retrieval.rendered,
        JSON.stringify(response.site_analysis),
        expiresAt,
      ]
    );

    logger.debug('Response cached', {
      cacheKey: cacheKey.substring(0, 12) + '...',
      url: response.final_url,
      ttlMs,
      expiresAt: expiresAt.toISOString(),
    });
  } catch (err) {
    // Cache store is best-effort — never fail the request because of it
    logger.warn('Failed to store cache entry', { error: errMsg(err) });
  }
}

// ---------------------------------------------------------------------------
// Cache eviction (background job)
// ---------------------------------------------------------------------------

let evictionTimer: ReturnType<typeof setInterval> | null = null;

export function startCacheEviction(): void {
  if (evictionTimer) return;
  const intervalMs = config.cacheEvictionIntervalMs || 600000;
  evictionTimer = setInterval(() => {
    evictExpiredEntries().catch(() => {});
  }, intervalMs);
  logger.info(`Cache eviction job started (every ${intervalMs / 1000}s)`);
}

export function stopCacheEviction(): void {
  if (evictionTimer) {
    clearInterval(evictionTimer);
    evictionTimer = null;
  }
}

async function evictExpiredEntries(): Promise<void> {
  try {
    const db = getPool();
    const result = await db.query(
      `DELETE FROM response_cache WHERE expires_at < NOW()`
    );
    if (result.rowCount && result.rowCount > 0) {
      logger.debug(`Cache eviction: removed ${result.rowCount} expired entries`);
    }
  } catch (err) {
    logger.warn('Cache eviction failed', { error: errMsg(err) });
  }
}

// ---------------------------------------------------------------------------
// Cache stats (for dashboard)
// ---------------------------------------------------------------------------

export async function getCacheStats(): Promise<{
  totalEntries: number;
  totalSizeBytes: number;
  hitCount: number;
}> {
  try {
    const db = getPool();
    const result = await db.query(
      `SELECT COUNT(*) as total_entries,
              COALESCE(SUM(octet_length(html)), 0) as total_size_bytes,
              COALESCE(SUM(hit_count), 0) as total_hits
       FROM response_cache
       WHERE expires_at > NOW()`
    );
    const row = result.rows[0];
    return {
      totalEntries: parseInt(row.total_entries, 10),
      totalSizeBytes: parseInt(row.total_size_bytes, 10),
      hitCount: parseInt(row.total_hits, 10),
    };
  } catch {
    return { totalEntries: 0, totalSizeBytes: 0, hitCount: 0 };
  }
}
