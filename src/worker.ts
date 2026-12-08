import { validateResidentialProxy } from './services/residential-proxy';
import os from 'os';
import { randomUUID } from 'crypto';
import { setTimeout as delay } from 'timers/promises';
import { config } from './config';
import { getPool, closeDatabase } from './services/database';
import { claimJob, cluster, queueError, reapJobs, executionKeys } from './services/distributed';
import { fetchHtml } from './services/orchestrator';
import { restoreSession, takeSession } from './services/session-store';
import { releaseWorkerSession } from './services/worker-session';
import { closePlaywrightBrowsers } from './strategies/playwright-fetch';
import { logger } from './utils/logger';
import { registerWorker, renewWorker } from './services/worker-registration';

// One execution slot is deliberate: bounded memory and per-job configuration isolation.
// Add machines before increasing browser density on the 8GB pilot hosts.
export async function runWorker(): Promise<void> {
  validateResidentialProxy();
  const id = process.env.FGX_WORKER_ID;
  if (!id || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw new Error('Set a unique FGX_WORKER_ID (letters, digits, underscore, hyphen).');
  const instance = randomUUID();
  const version = process.env.FGX_VERSION || 'development';
  config.rendererMaxConcurrency = 1;
  let stopping = false;
  let active: string | null = null;
  let controller: AbortController | null = null;
  const db = getPool();
  try { await registerWorker(id, instance, os.hostname(), version); }
  catch (error) { await closeDatabase(); throw error; }
  let previousCpu = process.cpuUsage();
  let previousTime = Date.now();
  let beating = false;
  let lastLease = Date.now();
  let lastHeartbeat = Date.now();
  const heartbeat = async () => {
    if (beating) return;
    beating = true;
    const activeId = active;
    const activeController = controller;
    try {
      const cpu = process.cpuUsage();
      const now = Date.now();
      const cpuPct = Math.round((cpu.user + cpu.system - previousCpu.user - previousCpu.system) / ((now - previousTime) * 1000) * 100);
      previousCpu = cpu; previousTime = now;
      const owned = await renewWorker(id, instance, { active, rssMB: Math.round(process.memoryUsage().rss/1048576), freeMB: Math.round(os.freemem()/1048576), cpuPct, platform: process.platform, stopping });
      if (!owned) {
        stopping = true;
        activeController?.abort(new Error('Worker identity ownership lost'));
        return;
      }
      lastHeartbeat = Date.now();
      if (activeId) {
        const lease = await db.query(`UPDATE fgx_jobs SET lease_until=now()+interval '15 seconds'
          WHERE id=$1 AND instance=$2 AND state='running' AND deadline>now() AND lease_until>now() RETURNING id`, [activeId,instance]);
        if (!lease.rowCount) activeController?.abort(new Error('Job cancelled or lease expired'));
        else if (active === activeId) lastLease = Date.now();
      }
    } catch { activeController?.abort(new Error('Database connection lost')); }
    finally { beating = false; }
  };
  const timer = setInterval(heartbeat, 2000);
  const watchdog = setInterval(() => {
    if (Date.now() - lastHeartbeat > 15000) {
      stopping = true;
      controller?.abort(new Error('Worker heartbeat renewal stalled'));
    }
    if (active && Date.now() - lastLease > 10000) controller?.abort(new Error('Worker lease renewal stalled'));
  }, 500);
  // A local watchdog also cancels execution if a database call hangs.
  let leaseWatch: ReturnType<typeof setTimeout> | undefined;
  const shutdown = () => { stopping = true; };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
  logger.info('FGX worker registered; use Workers in the dashboard to resume it', { workerId: id, version });
  let lastReap = 0;
  try {
    while (!stopping) {
      try {
        if (Date.now() - lastReap > 30000) { await reapJobs(); lastReap = Date.now(); }
        const job = await claimJob(id, instance);
        if (!job) { await delay(500); continue; }
        active = job.id;
        lastLease = Date.now();
        controller = new AbortController();
        const remaining = new Date(job.deadline).getTime() - Date.now();
        leaseWatch = setTimeout(() => controller?.abort(new Error('Total job deadline exceeded')), Math.max(1, remaining));
        let sessionConnection;
        const jobController = controller;
        const sessionError = () => jobController.abort(new Error('Session connection lost'));
        let snapshot;
        try {
          for (const [key,value] of Object.entries(job.settings || {})) {
            // These settings were created by the coordinator, never a public request.
            if (executionKeys.includes(key)) config[key] = value;
          }
          const request = { ...job.request, budgets: { ...job.request.budgets, max_total_latency_ms: Math.max(1,remaining) } };
          if (job.session_key) {
            sessionConnection = await db.connect();
            sessionConnection.on('error', sessionError);
            const acquired = await sessionConnection.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', ['fgx-session-' + cluster + ':' + job.session_key]);
            if (!acquired.rows[0].ok) throw new Error('Session still owned by another worker');
            const stored = await sessionConnection.query(`SELECT snapshot FROM fgx_sessions WHERE cluster=$1 AND id=$2 AND expires_at>now()`, [cluster,job.session_key]);
            restoreSession(job.session_key, stored.rows[0]?.snapshot);
            request.session_id = job.session_key;
          }
          let result = controller.signal.aborted ? queueError(job.id,'TIMEOUT','Job expired before execution.') : await fetchHtml(request, controller.signal, job.tenant, job.session_key || undefined);
          if ('session' in result && result.session) result.session.id = job.request.session_id;
          if (job.session_key) snapshot = takeSession(job.session_key);
          const finish = await db.connect();
          try {
            await finish.query('BEGIN');
            const saved = await finish.query(`UPDATE fgx_jobs SET state='completed',result=$3,finished_at=now(),request=NULL,settings=NULL
              WHERE id=$1 AND instance=$2 AND state='running' AND lease_until>now() AND deadline>now() RETURNING id`, [job.id,instance,result]);
            if (saved.rowCount && snapshot && !controller.signal.aborted) {
              const expiry = Math.min(snapshot.lastUsedAt + config.sessionTtlMs, snapshot.createdAt + config.sessionMaxAgeMs);
              await finish.query(`INSERT INTO fgx_sessions(cluster,id,snapshot,expires_at) VALUES($1,$2,$3,$4)
                ON CONFLICT(cluster,id) DO UPDATE SET snapshot=$3,expires_at=$4`, [cluster,job.session_key,snapshot,new Date(expiry)]);
            }
            await finish.query('COMMIT');
          } catch(e) { await finish.query('ROLLBACK'); throw e; }
          finally { finish.release(); }
          logger.info('Worker job finished', { workerId:id, jobId:job.id, success:'html' in result });
        } catch {
          // Never automatically replay uncertain actions or target writes after failure.
          await db.query(`UPDATE fgx_jobs SET state='failed',result=$3,finished_at=now(),request=NULL,settings=NULL
            WHERE id=$1 AND instance=$2 AND state='running'`, [job.id,instance,queueError(job.id,'INTERNAL_ERROR','Worker execution failed; request was not replayed.')]).catch(() => {});
          logger.warn('Worker job failed', { workerId:id, jobId:job.id });
        } finally {
          // Retire this process after cancellation: unfinished cleanup must never
          // overlap another job or mutate a subsequently restored session.
          if (controller.signal.aborted) stopping = true;
          if (job.session_key) takeSession(job.session_key);
          if (sessionConnection) {
            await releaseWorkerSession(sessionConnection, sessionError);
          }
          clearTimeout(leaseWatch); active = null; controller = null;
        }
      } catch { logger.warn('Worker coordinator unavailable; waiting before retry'); await delay(3000); }
    }
  } finally {
    clearInterval(timer);
    clearInterval(watchdog);
    process.off('SIGTERM', shutdown); process.off('SIGINT', shutdown);
    await closePlaywrightBrowsers();
    await db.query(`UPDATE fgx_workers SET heartbeat=now()-interval '1 minute' WHERE cluster=$1 AND id=$2 AND instance=$3`, [cluster,id,instance]).catch(() => {});
    await closeDatabase();
  }
}

if (require.main === module) runWorker().catch((error) => {
  // Codes aid diagnosis without logging connection strings or raw database errors.
  const code = typeof error?.code === 'string' && /^[A-Z0-9_]{2,48}$/.test(error.code) ? error.code : 'UNKNOWN';
  logger.error('Worker stopped; verify database connectivity and identity ownership', { code });
  process.exitCode = 1;
});
