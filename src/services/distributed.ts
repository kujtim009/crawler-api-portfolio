import { createHash, randomUUID } from 'crypto';
import { setTimeout as delay } from 'timers/promises';
import { config } from '../config';
import { FetchRequest, FetchResponse, ErrorCode } from '../types';
import { getPool } from './database';
import { logger } from '../utils/logger';

export const cluster = process.env.FGX_CLUSTER || 'production';
export const distributedEnabled = () => process.env.FGX_DISTRIBUTED === 'true';
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const queueError = (id: string, code: ErrorCode, message: string): FetchResponse => ({ trace_id: id, error: { code, message } });
const limit = (name: string, fallback: number) => Math.max(1, Math.min(10000, Number(process.env[name]) || fallback));
export const queueWaitTimeoutMs = () => {
  const value = Number(process.env.FGX_QUEUE_WAIT_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 1 ? Math.min(60000, Math.trunc(value)) : 10000;
};

// The state predicate arbitrates with claims: never report a safe retry for work
// that has already started. Persist the admission setting with each job.
export async function expireQueuedJobs(id: string | null = null): Promise<void> {
  await getPool().query(`UPDATE fgx_jobs SET state='failed', finished_at=now(),
    result=jsonb_build_object('trace_id',id,'retry_after_seconds',5,
      'error',jsonb_build_object('code','SERVER_BUSY','message',
        'No execution slot became available within the queue wait limit. Retrieval did not start. Retry after the indicated delay with jitter.'),
      'retrieval',jsonb_build_object('attempts',0,'rendered',false,'proxy_type','none')),
    request=NULL, settings=NULL
    WHERE cluster=$1 AND state='queued' AND deadline>now()
      AND ($2::text IS NULL OR id=$2)
      AND created_at + COALESCE((settings->>'queueWaitTimeoutMs')::int,10000)*interval '1 millisecond'<=now()`, [cluster,id]);
}

// All tables are dedicated to FGX. A cluster name isolates staging from production.
export async function initDistributed(): Promise<void> {
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS fgx_workers (
      cluster text NOT NULL, id text NOT NULL, instance text NOT NULL,
      hostname text NOT NULL, version text NOT NULL, capacity int NOT NULL,
      desired text NOT NULL DEFAULT 'paused', heartbeat timestamptz NOT NULL DEFAULT now(),
      metrics jsonb NOT NULL DEFAULT '{}', PRIMARY KEY(cluster,id)
    );
    CREATE TABLE IF NOT EXISTS fgx_jobs (
      id text PRIMARY KEY, cluster text NOT NULL, domain text NOT NULL, tenant text NOT NULL,
      dedup text, session_key text, request jsonb, settings jsonb,
      state text NOT NULL DEFAULT 'queued', worker_id text, instance text,
      created_at timestamptz NOT NULL DEFAULT now(), deadline timestamptz NOT NULL,
      started_at timestamptz, finished_at timestamptz, lease_until timestamptz,
      result jsonb, waiters int NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS fgx_jobs_queue ON fgx_jobs(cluster,state,created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS fgx_jobs_dedup ON fgx_jobs(cluster,dedup)
      WHERE dedup IS NOT NULL AND state IN ('queued','running');
    CREATE TABLE IF NOT EXISTS fgx_sessions (
      cluster text NOT NULL, id text NOT NULL, snapshot jsonb NOT NULL,
      expires_at timestamptz NOT NULL, PRIMARY KEY(cluster,id)
    );
  `);
}

// Only execution settings travel with a job. No API keys, DB URL or dashboard credentials.
export const executionKeys = ['defaultTimeoutMs', 'maxResponseBytes', 'maxRedirects', 'maxRetries',
  'retryBaseDelayMs', 'retryMaxDelayMs', 'circuitBreakerThreshold', 'circuitBreakerResetMs',
  'rendererTimeoutMs', 'sessionTtlMs', 'sessionMaxAgeMs', 'sessionMaxCount',
  'cacheEnabled', 'cacheDefaultTtlMs', 'cacheMaxTtlMs', 'bpmCountry', 'proxyRejectUnauthorized'];

export async function reapJobs(): Promise<void> {
  await expireQueuedJobs();
  await getPool().query(`UPDATE fgx_jobs SET state='failed', finished_at=now(), request=NULL, settings=NULL,
    result=jsonb_build_object('trace_id',id,'error',jsonb_build_object('code','TIMEOUT',
      'message',CASE WHEN deadline<=now() THEN 'Total deadline exceeded, including queue wait.'
      ELSE 'Worker lease lost; execution outcome may be unknown. The job was not replayed.' END))
    WHERE cluster=$1 AND (state='queued' AND deadline<=now() OR state='running' AND (deadline<=now() OR lease_until<=now()))`, [cluster]);
  await getPool().query(`DELETE FROM fgx_jobs WHERE cluster=$1 AND finished_at < now()-interval '1 hour'`, [cluster]);
  await getPool().query(`DELETE FROM fgx_sessions WHERE cluster=$1 AND expires_at<now()`, [cluster]);
}

export async function enqueue(request: FetchRequest, tenant: string): Promise<string> {
  const db = await getPool().connect();
  try {
    await db.query('BEGIN');
    // Serialize admission and claim limits for this cluster across all processes.
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['fgx-admission-' + cluster]);
    const scope = digest(tenant);
    const clean = { ...request, signal: undefined, deadlineAt: undefined };
    const dedup = request.idempotency_key ? digest(scope + JSON.stringify(clean)) : null;
    if (dedup) {
      const existing = await db.query(`UPDATE fgx_jobs SET waiters=waiters+1
        WHERE cluster=$1 AND dedup=$2 AND state IN ('queued','running') RETURNING id`, [cluster, dedup]);
      if (existing.rowCount) { await db.query('COMMIT'); return existing.rows[0].id; }
    }
    const count = await db.query(`SELECT count(*)::int AS n FROM fgx_jobs WHERE cluster=$1 AND state IN ('queued','running')`, [cluster]);
    if (count.rows[0].n >= limit('FGX_QUEUE_LIMIT', 200)) throw new Error('Distributed queue is full');
    const id = randomUUID();
    await db.query(`INSERT INTO fgx_jobs(id,cluster,domain,tenant,dedup,session_key,request,settings,deadline)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+$9*interval '1 millisecond')`,
      [id, cluster, new URL(request.url).hostname, scope, dedup,
        request.session_id ? digest(scope + ':' + request.session_id) : null, clean,
        { ...Object.fromEntries(executionKeys.map(k => [k, config[k]])), queueWaitTimeoutMs: queueWaitTimeoutMs() },
        Math.max(1, Math.min(request.budgets?.max_total_latency_ms ?? config.maxBudgetMs, config.maxBudgetMs))]);
    await db.query('COMMIT');
    return id;
  } catch (e) { await db.query('ROLLBACK'); throw e; }
  finally { db.release(); }
}

export async function dispatch(request: FetchRequest, signal?: AbortSignal, tenant = ''): Promise<FetchResponse> {
  if (signal?.aborted) return queueError(randomUUID(), 'TIMEOUT', 'Request cancelled.');
  try { new URL(request.url); }
  catch { return queueError(randomUUID(), 'INVALID_URL', 'Invalid URL format.'); }
  let id: string;
  try { id = await enqueue(request, tenant); }
  catch { return queueError(randomUUID(), 'SERVER_BUSY', 'Distributed queue unavailable or full. Retry later.'); }
  try {
    while (!signal?.aborted) {
      const result = await getPool().query(`SELECT state,result,deadline,worker_id,started_at,created_at FROM fgx_jobs WHERE id=$1 AND cluster=$2`, [id, cluster]);
      const row = result.rows[0];
      if (!row) return queueError(id, 'INTERNAL_ERROR', 'Queued request no longer available.');
      if (row.result) return { ...row.result, trace_id: randomUUID(), execution: {
        job_id: id, worker_id: row.worker_id,
        queue_ms: row.started_at ? new Date(row.started_at).getTime() - new Date(row.created_at).getTime() : null,
      } };
      if (new Date(row.deadline).getTime() <= Date.now()) return queueError(id, 'TIMEOUT', 'Total deadline exceeded, including queue wait.');
      if (row.state === 'cancelled') return queueError(id, 'TIMEOUT', 'Request cancelled.');
      if (row.state === 'queued') await expireQueuedJobs(id);
      await delay(250, undefined, { signal }).catch(() => {});
    }
    return queueError(id, 'TIMEOUT', 'Request cancelled.');
  } finally {
    // One disconnected subscriber must not cancel a shared idempotent request.
    await getPool().query(`UPDATE fgx_jobs SET waiters=GREATEST(0,waiters-1),
      state=CASE WHEN waiters<=1 AND state IN ('queued','running') THEN 'cancelled' ELSE state END,
      finished_at=CASE WHEN waiters<=1 AND state IN ('queued','running') THEN now() ELSE finished_at END
      WHERE id=$1 AND cluster=$2`, [id, cluster]).catch(() => {
        // The completed response or original error takes precedence over bookkeeping.
        // Deadline/lease reaping remains the fallback if cancellation cannot be saved.
        logger.warn('Distributed subscriber cleanup failed; deadline reaping remains active', { jobId: id });
      });
  }
}

export async function claimJob(workerId: string, instance: string): Promise<any | null> {
  const db = await getPool().connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['fgx-admission-' + cluster]);
    const w = await db.query(`SELECT * FROM fgx_workers WHERE cluster=$1 AND id=$2 AND instance=$3
      AND desired='running' AND heartbeat>now()-interval '15 seconds' FOR UPDATE`, [cluster, workerId, instance]);
    if (!w.rowCount) { await db.query('COMMIT'); return null; }
    const counts = await db.query(`SELECT count(*)::int AS total,
      count(*) FILTER(WHERE worker_id=$2)::int AS local FROM fgx_jobs WHERE cluster=$1 AND state='running'`, [cluster,workerId]);
    if (counts.rows[0].local >= w.rows[0].capacity || counts.rows[0].total >= limit('FGX_GLOBAL_CONCURRENCY', 12)) {
      await db.query('COMMIT'); return null;
    }
    // All slots on a physical host share its memory budget. The admission lock
    // above serializes this check with claims from other worker processes.
    if (process.env.FGX_HOST_CONCURRENCY) {
      const hostLimit = Number(process.env.FGX_HOST_CONCURRENCY);
      if (!Number.isInteger(hostLimit) || hostLimit < 1 || hostLimit > 1000) throw new Error('Invalid FGX_HOST_CONCURRENCY');
      const hostJobs = await db.query(`SELECT count(*)::int AS total FROM fgx_jobs j
        JOIN fgx_workers w ON w.cluster=j.cluster AND w.id=j.worker_id
        WHERE j.cluster=$1 AND j.state='running' AND w.hostname=$2`, [cluster,w.rows[0].hostname]);
      if (hostJobs.rows[0].total >= hostLimit) { await db.query('COMMIT'); return null; }
    }
    const found = await db.query(`SELECT j.* FROM fgx_jobs j WHERE j.cluster=$1 AND j.state='queued' AND j.deadline>now()
      AND j.created_at + COALESCE((j.settings->>'queueWaitTimeoutMs')::int,10000)*interval '1 millisecond'>now()
      AND (SELECT count(*) FROM fgx_jobs a WHERE a.cluster=j.cluster AND a.state='running' AND a.domain=j.domain)<$2
      AND (j.session_key IS NULL OR NOT EXISTS(SELECT 1 FROM fgx_jobs s WHERE s.cluster=j.cluster AND s.state='running' AND s.session_key=j.session_key))
      ORDER BY j.created_at,j.id FOR UPDATE SKIP LOCKED LIMIT 1`, [cluster,limit('FGX_DOMAIN_CONCURRENCY', 10)]);
    if (!found.rowCount) { await db.query('COMMIT'); return null; }
    const job = found.rows[0];
    await db.query(`UPDATE fgx_jobs SET state='running',worker_id=$2,instance=$3,started_at=now(),lease_until=now()+interval '15 seconds' WHERE id=$1`, [job.id,workerId,instance]);
    await db.query('COMMIT');
    return job;
  } catch (e) { await db.query('ROLLBACK'); throw e; }
  finally { db.release(); }
}

export async function clusterStatus(): Promise<any> {
  const [workers, jobs, recent] = await Promise.all([
    getPool().query(`SELECT id,hostname,version,capacity,desired,heartbeat,metrics,
      heartbeat>now()-interval '15 seconds' AS online FROM fgx_workers WHERE cluster=$1 ORDER BY id`, [cluster]),
    getPool().query(`SELECT state,count(*)::int AS count FROM fgx_jobs WHERE cluster=$1 GROUP BY state`, [cluster]),
    getPool().query(`SELECT id,domain,state,worker_id,created_at,started_at,finished_at,
      result->'error'->>'code' AS error_code FROM fgx_jobs WHERE cluster=$1 ORDER BY created_at DESC LIMIT 30`, [cluster]),
  ]);
  return { enabled: distributedEnabled(), cluster, workers: workers.rows, jobs: jobs.rows, recent: recent.rows };
}
