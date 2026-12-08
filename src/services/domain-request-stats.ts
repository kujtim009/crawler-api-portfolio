import { getPool } from './database';

/** Request outcomes, independent of strategy-learning counters. */
export interface DomainRequestStats {
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  unknownRequests: number;
  successRate: number | null;
  avgLatencyMs: number | null;
}

// Shared by the domain directory and detail query. Count every retained log,
// including cached, forced-strategy and zero-attempt requests, once.
export const domainRequestStatsColumns = `
  COUNT(*)::int AS request_total,
  COUNT(*) FILTER (WHERE http_status >= 200 AND http_status < 300)::int AS request_success,
  COUNT(*) FILTER (WHERE http_status > 0 AND (http_status < 200 OR http_status >= 300))::int AS request_failed,
  COUNT(*) FILTER (WHERE http_status IS NULL OR http_status <= 0)::int AS request_unknown,
  ROUND(AVG(total_ms))::int AS request_avg_ms`;

export function mapDomainRequestStats(row: Record<string, any>): DomainRequestStats {
  const totalRequests = Number(row.request_total || 0);
  const successfulRequests = Number(row.request_success || 0);
  return {
    totalRequests,
    successfulRequests,
    failedRequests: Number(row.request_failed || 0),
    unknownRequests: Number(row.request_unknown || 0),
    successRate: totalRequests ? Math.round(successfulRequests / totalRequests * 1000) / 10 : null,
    avgLatencyMs: row.request_avg_ms == null ? null : Number(row.request_avg_ms),
  };
}

export async function getDomainRequestStats(domain: string): Promise<DomainRequestStats> {
  const result = await getPool().query(
    `SELECT ${domainRequestStatsColumns} FROM request_logs WHERE domain = $1`, [domain]
  );
  return mapDomainRequestStats(result.rows[0]);
}
