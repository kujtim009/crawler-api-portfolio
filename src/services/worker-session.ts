import type { PoolClient } from 'pg';
import { logger } from '../utils/logger';

/** Never return a possibly locked connection to the pool for another job. */
export async function releaseWorkerSession(client: PoolClient, onError: (error: Error) => void): Promise<void> {
  let destroy = false;
  try {
    await client.query('SELECT pg_advisory_unlock_all()');
  } catch {
    destroy = true;
    logger.warn('Worker session unlock failed; discarding the database connection');
  } finally {
    client.off('error', onError);
    client.release(destroy);
  }
}
