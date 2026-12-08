import { getPool } from './database';
import { cluster } from './distributed';

// A worker identity expires independently of its TCP connection. An SSH forwarding
// process can outlive its client and keep a session advisory lock held indefinitely.
// Sixty seconds exceeds both the 15-second job lease and local cancellation watchdog.
export async function registerWorker(id: string, instance: string, hostname: string, version: string): Promise<void> {
  const result = await getPool().query(`INSERT INTO fgx_workers(cluster,id,instance,hostname,version,capacity)
    VALUES($1,$2,$3,$4,$5,1) ON CONFLICT(cluster,id) DO UPDATE
    SET instance=$3,hostname=$4,version=$5,capacity=1,heartbeat=now(),metrics='{}'
    WHERE fgx_workers.heartbeat < now()-interval '60 seconds'
      AND NOT EXISTS (SELECT 1 FROM fgx_jobs j WHERE j.cluster=$1 AND j.worker_id=$2
        AND j.state='running' AND j.lease_until>now())
    RETURNING id`, [cluster,id,instance,hostname,version]);
  if (!result.rowCount) {
    throw Object.assign(new Error('Worker identity is still live or owns an active job lease'), { code: 'WORKER_ID_ACTIVE' });
  }
}

export async function renewWorker(id: string, instance: string, metrics: Record<string, unknown>): Promise<boolean> {
  const result = await getPool().query(`UPDATE fgx_workers SET heartbeat=now(),metrics=$4
    WHERE cluster=$1 AND id=$2 AND instance=$3`, [cluster,id,instance,metrics]);
  return result.rowCount === 1;
}
