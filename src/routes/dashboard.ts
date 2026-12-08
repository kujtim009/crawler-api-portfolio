import { getDomainRequestStats } from '../services/domain-request-stats';
import { getRendererStats } from '../services/renderer-pool';
import { Router, Request, Response } from 'express';
import os from 'os';
import { getRecentLogs, getStats, LogFilters } from '../services/request-log';
import { getCacheStats } from '../services/response-cache';
import { getAllDomainSummaries, getDomainDetail, getDomainRequestLogs, clearDomainIntel, SiteConfig } from '../services/domain-intelligence';
import { config, CONFIG_META, updateConfig } from '../config';
import { logger, errMsg } from '../utils/logger';
import { clusterStatus, cluster } from '../services/distributed';
import { getPool } from '../services/database';

export const dashboardRouter = Router();

dashboardRouter.get('/api/dashboard/workers', async (_req, res) => {
  try { res.json(await clusterStatus()); }
  catch { res.status(503).json({ error: 'Worker monitoring unavailable' }); }
});

dashboardRouter.put('/api/dashboard/workers/:id', async (req, res) => {
  const desired = req.body?.desired;
  if (!['running','paused','draining'].includes(desired)) {
    res.status(400).json({ error: 'Use running, paused or draining' }); return;
  }
  try {
    const result = await getPool().query(`UPDATE fgx_workers SET desired=$3 WHERE cluster=$1 AND id=$2 RETURNING id`, [cluster,req.params.id,desired]);
    res.status(result.rowCount ? 200 : 404).json(result.rowCount ? { success:true } : { error:'Worker not found' });
  } catch { res.status(503).json({ error: 'Worker control unavailable' }); }
});

// CPU snapshot for delta-based usage calculation
let prevCpuTimes: { idle: number; total: number } | null = null;

function sampleCpuTimes(): { idle: number; total: number } {
  const cpus = os.cpus();
  return cpus.reduce((acc, cpu) => {
    const total = Object.values(cpu.times).reduce((a, b) => a + b, 0);
    return { idle: acc.idle + cpu.times.idle, total: acc.total + total };
  }, { idle: 0, total: 0 });
}

function getCpuUsagePct(): number {
  const current = sampleCpuTimes();
  if (!prevCpuTimes) {
    prevCpuTimes = current;
    return 0;
  }
  const idleDelta = current.idle - prevCpuTimes.idle;
  const totalDelta = current.total - prevCpuTimes.total;
  prevCpuTimes = current;
  if (totalDelta === 0) return 0;
  return Math.round(((totalDelta - idleDelta) / totalDelta) * 100);
}

// Take an initial sample at startup so the first request already has a baseline
prevCpuTimes = sampleCpuTimes();

// Dashboard API: system stats
dashboardRouter.get('/api/dashboard/stats', async (_req: Request, res: Response) => {
  try {
    const [stats, cacheStats] = await Promise.all([getStats(), getCacheStats()]);
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const cpus = os.cpus();

    res.json({
      cache: cacheStats,
      system: {
        uptime: Math.floor(process.uptime()),
        memoryMB: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
        activeRenderers: getRendererStats().active,
        queuedRenderers: getRendererStats().queued,
        maxRenderers: config.rendererMaxConcurrency,
        osTotalMemMB: Math.round(totalMem / 1024 / 1024),
        osUsedMemMB: Math.round((totalMem - freeMem) / 1024 / 1024),
        osFreeMemMB: Math.round(freeMem / 1024 / 1024),
        cpuCount: cpus.length,
        cpuModel: cpus[0]?.model || 'Unknown',
        cpuUsagePct: getCpuUsagePct(),
      },
      requests: stats,
    });
  } catch (err) {
    logger.error('Failed to fetch dashboard stats', { error: errMsg(err) });
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// Dashboard API: recent request logs
dashboardRouter.get('/api/dashboard/logs', async (req: Request, res: Response) => {
  try {
    const limit = Math.max(1, Math.min(parseInt(req.query.limit as string) || 50, 200));
    const offset = Math.max(0, parseInt(req.query.offset as string) || 0);
    const filters: LogFilters = {};
    if (req.query.domain) filters.domain = req.query.domain as string;
    if (req.query.strategy) filters.strategy = req.query.strategy as string;
    if (req.query.status) filters.status = req.query.status as string;
    if (req.query.method) filters.method = req.query.method as string;
    if (req.query.errorCode) filters.errorCode = req.query.errorCode as string;
    if (req.query.rendered) filters.rendered = req.query.rendered === 'true';
    if (req.query.search) filters.search = req.query.search as string;
    if (req.query.cacheStatus) filters.cacheStatus = req.query.cacheStatus as string;
    const { logs, total } = await getRecentLogs(limit, offset, filters);
    res.json({ logs, count: total });
  } catch (err) {
    logger.error('Failed to fetch dashboard logs', { error: errMsg(err) });
    res.status(500).json({ error: 'Failed to fetch logs' });
  }
});

// Dashboard API: current config with metadata (values + descriptions + editability)
dashboardRouter.get('/api/dashboard/config', (_req: Request, res: Response) => {
  const items = CONFIG_META.map(meta => ({
    key: meta.key,
    label: meta.label,
    description: meta.description,
    group: meta.group,
    type: meta.type,
    unit: meta.unit || null,
    value: Array.isArray(config[meta.key]) ? config[meta.key].join(', ') : config[meta.key],
  }));
  res.json({ items });
});

// Dashboard API: update config values at runtime
dashboardRouter.put('/api/dashboard/config', (req: Request, res: Response) => {
  try {
    const updates = req.body;
    if (!updates || typeof updates !== 'object') {
      res.status(400).json({ error: 'Request body must be a JSON object of key-value pairs' });
      return;
    }
    const updatedKeys = updateConfig(updates);
    if (updatedKeys.length === 0) {
      res.status(400).json({ error: 'No valid editable config keys provided' });
      return;
    }
    logger.info('Config updated via dashboard', { keys: updatedKeys });
    res.json({ success: true, updated: updatedKeys });
  } catch (err) {
    logger.error('Failed to update config', { error: errMsg(err) });
    res.status(500).json({ error: 'Failed to update config' });
  }
});

// Dashboard API: domain intelligence — list all domains
dashboardRouter.get('/api/dashboard/domains', async (req: Request, res: Response) => {
  try {
    const search = (req.query.search as string) || undefined;
    const limit = Math.max(1, Math.min(parseInt(req.query.limit as string) || 50, 200));
    const offset = Math.max(0, parseInt(req.query.offset as string) || 0);
    const result = await getAllDomainSummaries(search, limit, offset);
    res.json(result);
  } catch (err) {
    logger.error('Failed to fetch domain summaries', { error: errMsg(err) });
    res.status(500).json({ error: 'Failed to fetch domain summaries' });
  }
});

// Dashboard API: domain intelligence — single domain detail
dashboardRouter.get('/api/dashboard/domains/:domain', async (req: Request, res: Response) => {
  try {
    const domain = req.params.domain as string;
    const [detail, logs, requestStats] = await Promise.all([
      getDomainDetail(domain),
      getDomainRequestLogs(domain, 50, 0),
      getDomainRequestStats(domain),
    ]);
    if (!detail && !logs.length) {
      res.status(404).json({ error: 'Domain not found' });
      return;
    }
    res.json({ ...(detail || { domain, strategies: [], totalAttempts: 0, totalSuccess: 0,
      totalFail: 0, totalChallenges: 0, successRate: 0, avgLatencyMs: 0,
      bestStrategy: null, antibotProvider: null }), requestStats, recentLogs: logs });
  } catch (err) {
    logger.error('Failed to fetch domain detail', { error: errMsg(err) });
    res.status(500).json({ error: 'Failed to fetch domain detail' });
  }
});

// Dashboard API: domain intelligence — clear/reset domain intel
dashboardRouter.delete('/api/dashboard/domains/:domain/intel', async (req: Request, res: Response) => {
  try {
    const domain = req.params.domain as string;
    await clearDomainIntel(domain);
    res.json({ success: true, message: `Intelligence cleared for ${domain}` });
  } catch (err) {
    logger.error('Failed to clear domain intelligence', { error: errMsg(err) });
    res.status(500).json({ error: 'Failed to clear domain intelligence' });
  }
});

// Dashboard API: domain-stats telemetry — aggregate success rates, antibot providers, throttled domains
dashboardRouter.get('/api/dashboard/domain-stats', async (_req: Request, res: Response) => {
  try {
    const { getPool } = await import('../services/database');
    const db = getPool();

    const [overallRes, topFailingRes, antibotRes, throttledRes, strategyRes] = await Promise.all([
      // Overall success rate
      db.query(`
        SELECT
          SUM(success_count)::int AS total_success,
          SUM(fail_count)::int AS total_fail,
          SUM(challenge_count)::int AS total_challenges,
          COUNT(DISTINCT domain)::int AS total_domains
        FROM domain_intelligence
      `),
      // Top 10 failing domains (lowest success rate, at least 5 attempts)
      db.query(`
        SELECT domain,
          SUM(success_count)::int AS successes,
          SUM(fail_count)::int AS failures,
          SUM(success_count + fail_count)::int AS total,
          ROUND(SUM(success_count)::numeric / NULLIF(SUM(success_count + fail_count), 0) * 100)::int AS success_rate,
          MAX(antibot_provider) AS antibot_provider
        FROM domain_intelligence
        GROUP BY domain
        HAVING SUM(success_count + fail_count) >= 5
        ORDER BY success_rate ASC, total DESC
        LIMIT 10
      `),
      // Antibot provider distribution
      db.query(`
        SELECT antibot_provider, COUNT(DISTINCT domain)::int AS domain_count
        FROM domain_intelligence
        WHERE antibot_provider IS NOT NULL
        GROUP BY antibot_provider
        ORDER BY domain_count DESC
      `),
      // Domains currently auto-throttled (consecutive_failures >= 3)
      db.query(`
        SELECT domain, consecutive_failures, last_complete_failure_at,
          requires_render, requires_residential_proxy, antibot_provider,
          min_successful_tier, avg_success_latency_ms
        FROM domain_site_config
        WHERE consecutive_failures >= 3
        ORDER BY consecutive_failures DESC
        LIMIT 20
      `),
      // Strategy success rates across all domains
      db.query(`
        SELECT strategy,
          SUM(success_count)::int AS successes,
          SUM(fail_count)::int AS failures,
          SUM(success_count + fail_count)::int AS total,
          ROUND(SUM(success_count)::numeric / NULLIF(SUM(success_count + fail_count), 0) * 100)::int AS success_rate,
          ROUND(AVG(avg_latency_ms))::int AS avg_latency_ms
        FROM domain_intelligence
        GROUP BY strategy
        ORDER BY total DESC
      `),
    ]);

    const overall = overallRes.rows[0] || {};
    const totalAttempts = (overall.total_success || 0) + (overall.total_fail || 0);

    res.json({
      overall: {
        total_domains: overall.total_domains || 0,
        total_attempts: totalAttempts,
        total_success: overall.total_success || 0,
        total_fail: overall.total_fail || 0,
        total_challenges: overall.total_challenges || 0,
        success_rate: totalAttempts > 0 ? Math.round((overall.total_success / totalAttempts) * 100) : 0,
      },
      top_failing_domains: topFailingRes.rows.map(r => ({
        domain: r.domain,
        successes: r.successes,
        failures: r.failures,
        total: r.total,
        success_rate: r.success_rate,
        antibot_provider: r.antibot_provider,
      })),
      antibot_providers: antibotRes.rows.map(r => ({
        provider: r.antibot_provider,
        domain_count: r.domain_count,
      })),
      throttled_domains: throttledRes.rows.map(r => ({
        domain: r.domain,
        consecutive_failures: r.consecutive_failures,
        last_failure_at: r.last_complete_failure_at,
        requires_render: r.requires_render,
        requires_residential_proxy: r.requires_residential_proxy,
        antibot_provider: r.antibot_provider,
      })),
      strategy_stats: strategyRes.rows.map(r => ({
        strategy: r.strategy,
        successes: r.successes,
        failures: r.failures,
        total: r.total,
        success_rate: r.success_rate,
        avg_latency_ms: r.avg_latency_ms,
      })),
    });
  } catch (err) {
    logger.error('Failed to fetch domain stats', { error: errMsg(err) });
    res.status(500).json({ error: 'Failed to fetch domain stats' });
  }
});
