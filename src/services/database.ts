import { Pool } from 'pg';
import { config } from '../config';
import { logger } from '../utils/logger';

let pool: Pool | null = null;

export function getPool(): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: config.databaseUrl,
      min: config.dbPoolMin,
      max: config.dbPoolMax,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
      query_timeout: 10000,
      statement_timeout: 10000,
    });

    pool.on('error', (err) => {
      logger.error('Unexpected database pool error', { error: err.message });
    });
  }
  return pool;
}

export async function initDatabase(): Promise<void> {
  const db = getPool();

  await db.query(`
    CREATE TABLE IF NOT EXISTS request_logs (
      id TEXT PRIMARY KEY,
      trace_id TEXT NOT NULL,
      timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      url TEXT NOT NULL,
      method TEXT NOT NULL DEFAULT 'GET',
      strategy TEXT,
      status_code INTEGER,
      http_status INTEGER,
      rendered BOOLEAN DEFAULT FALSE,
      attempts INTEGER DEFAULT 1,
      total_ms INTEGER DEFAULT 0,
      error_code TEXT,
      error_message TEXT,
      api_key TEXT,
      domain TEXT,
      site_difficulty TEXT,
      difficulty_score INTEGER,
      antibot_provider TEXT,
      challenge_detected BOOLEAN DEFAULT FALSE,
      cache_status TEXT
    )
  `);

  // Migration: add cache_status column if missing (existing installs)
  await db.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'request_logs' AND column_name = 'cache_status'
      ) THEN
        ALTER TABLE request_logs ADD COLUMN cache_status TEXT;
      END IF;
    END $$
  `);

  // Migration: add proxy_type column if missing (existing installs)
  await db.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'request_logs' AND column_name = 'proxy_type'
      ) THEN
        ALTER TABLE request_logs ADD COLUMN proxy_type TEXT;
      END IF;
    END $$
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_request_logs_timestamp ON request_logs (timestamp DESC)
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_request_logs_domain ON request_logs (domain)
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_request_logs_api_key ON request_logs (api_key)
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_request_logs_cache_status ON request_logs (cache_status)
  `);

  // Response cache table
  await db.query(`
    CREATE TABLE IF NOT EXISTS response_cache (
      cache_key    TEXT PRIMARY KEY,
      url          TEXT NOT NULL,
      final_url    TEXT NOT NULL,
      status_code  INTEGER NOT NULL,
      response_headers JSONB,
      html         TEXT NOT NULL,
      strategy     TEXT,
      rendered     BOOLEAN DEFAULT FALSE,
      site_analysis JSONB,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at   TIMESTAMPTZ NOT NULL,
      hit_count    INTEGER DEFAULT 0
    )
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_cache_expires ON response_cache (expires_at)
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_cache_url ON response_cache (url)
  `);

  logger.info('Database initialized and migrations applied');
}

export async function closeDatabase(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
    logger.info('Database pool closed');
  }
}
