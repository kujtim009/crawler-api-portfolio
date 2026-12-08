import { SessionCookie, SessionContext, StrategyName } from '../types';
import { config } from '../config';
import { logger } from '../utils/logger';

interface StoredSession {
  id: string;
  cookies: SessionCookie[];
  proxyUrl: string | null;
  lastUrl: string | null;
  lastStrategy: StrategyName | null;
  createdAt: number;
  lastUsedAt: number;
  requestCount: number;
  locked: boolean; // Concurrency lock — one request per session at a time
}

// In-memory session store
const sessions: Map<string, StoredSession> = new Map();

// The worker owns a distributed session exclusively while its job is running.
// Snapshots stay in the private database; cookies are never dashboard metadata.
export function restoreSession(id: string, snapshot?: StoredSession): void {
  sessions.delete(id);
  if (snapshot) sessions.set(id, { ...snapshot, id, locked: false });
}

export function takeSession(id: string): StoredSession | undefined {
  const snapshot = sessions.get(id);
  sessions.delete(id);
  return snapshot ? { ...snapshot, locked: false } : undefined;
}

// Eviction interval handle
let evictionInterval: ReturnType<typeof setInterval> | null = null;

// Session limits are read from config at runtime (configurable via env vars + dashboard)
function getSessionTtlMs(): number { return config.sessionTtlMs || 1800000; }
function getSessionMaxAgeMs(): number { return config.sessionMaxAgeMs || 86400000; }
function getMaxSessions(): number { return config.sessionMaxCount || 1000; }

/**
 * Start the background eviction timer.
 * Called once at app startup.
 */
export function startSessionEviction(): void {
  if (evictionInterval) return;
  evictionInterval = setInterval(() => {
    evictExpiredSessions();
  }, 60_000); // Check every minute
}

/**
 * Stop the eviction timer (for graceful shutdown).
 */
export function stopSessionEviction(): void {
  if (evictionInterval) {
    clearInterval(evictionInterval);
    evictionInterval = null;
  }
  sessions.clear();
}

/**
 * Get or create a session. Returns the SessionContext for use by strategies.
 * If the session exists, it's loaded. If not, a new one is created.
 *
 * Throws if the session is currently locked (concurrent request on same session).
 */
export function acquireSession(
  sessionId: string,
  proxyUrl?: string
): SessionContext {
  let stored = sessions.get(sessionId);

  if (stored) {
    // Check if expired
    const now = Date.now();
    if (!stored.locked && (now - stored.lastUsedAt > getSessionTtlMs() || now - stored.createdAt > getSessionMaxAgeMs())) {
      sessions.delete(sessionId);
      stored = undefined;
      logger.debug('Session expired, creating new', { sessionId });
    }
  }

  if (stored) {
    // Check concurrency lock
    if (stored.locked) {
      throw new SessionLockedError(sessionId);
    }

    // Lock it
    stored.locked = true;
    stored.lastUsedAt = Date.now();
    stored.requestCount++;

    return {
      sessionId: stored.id,
      cookies: stored.cookies,
      proxyUrl: stored.proxyUrl,
      referrer: stored.lastUrl,
      lastStrategy: stored.lastStrategy,
    };
  }

  // New session — enforce max sessions limit
  if (sessions.size >= getMaxSessions()) {
    evictOldestSession();
  }

  const now = Date.now();

  const newSession: StoredSession = {
    id: sessionId,
    cookies: [],
    proxyUrl: proxyUrl || null,
    lastUrl: null,
    lastStrategy: null,
    createdAt: now,
    lastUsedAt: now,
    requestCount: 1,
    locked: true,
  };

  sessions.set(sessionId, newSession);

  logger.info('Session created', {
    sessionId,
    proxyUrl: proxyUrl ? new URL(proxyUrl).hostname : 'none',
  });

  return {
    sessionId: newSession.id,
    cookies: [],
    proxyUrl: newSession.proxyUrl,
    referrer: null,
    lastStrategy: null,
  };
}

/**
 * Update a session after a successful request.
 * Saves cookies, last URL (for referrer), and last strategy used.
 * Unlocks the session.
 */
export function updateSession(
  sessionId: string,
  cookies: SessionCookie[],
  lastUrl: string,
  lastStrategy: StrategyName,
  proxyUrl?: string | null
): void {
  const stored = sessions.get(sessionId);
  if (!stored) return;

  // Merge cookies: new cookies override existing ones by name+domain+path
  const cookieMap = new Map<string, SessionCookie>();
  for (const c of stored.cookies) {
    cookieMap.set(`${c.name}|${c.domain}|${c.path}`, c);
  }
  for (const c of cookies) {
    cookieMap.set(`${c.name}|${c.domain}|${c.path}`, c);
  }
  stored.cookies = Array.from(cookieMap.values());

  stored.lastUrl = lastUrl;
  stored.lastStrategy = lastStrategy;
  // Bind the session to the proxy endpoint that just succeeded so future requests
  // can be reported/reused against the same exit. Only overwrite when a value is
  // provided (a direct-connection success stores '' to clear any prior binding).
  if (proxyUrl !== undefined) {
    stored.proxyUrl = proxyUrl || null;
  }
  stored.lastUsedAt = Date.now();
  stored.locked = false;

  logger.debug('Session updated', {
    sessionId,
    cookieCount: stored.cookies.length,
    lastUrl,
    proxyUrl: stored.proxyUrl ? new URL(stored.proxyUrl).host : 'direct',
    requestCount: stored.requestCount,
  });
}

/**
 * Release the session lock without updating (e.g., on request failure).
 */
export function releaseSession(sessionId: string): void {
  const stored = sessions.get(sessionId);
  if (stored) {
    stored.locked = false;
  }
}

/**
 * Get session metadata for API response.
 */
export function getSessionMeta(sessionId: string): {
  id: string;
  request_count: number;
  created_at: string;
  expires_at: string;
} | null {
  const stored = sessions.get(sessionId);
  if (!stored) return null;

  return {
    id: stored.id,
    request_count: stored.requestCount,
    created_at: new Date(stored.createdAt).toISOString(),
    expires_at: new Date(stored.lastUsedAt + getSessionTtlMs()).toISOString(),
  };
}

/**
 * Get total number of active sessions (for dashboard/monitoring).
 */
export function getActiveSessionCount(): number {
  return sessions.size;
}

/**
 * Evict all expired sessions.
 */
function evictExpiredSessions(): void {
  const now = Date.now();
  let evicted = 0;

  for (const [id, session] of sessions) {
    const idleExpired = now - session.lastUsedAt > getSessionTtlMs();
    const ageExpired = now - session.createdAt > getSessionMaxAgeMs();
    if (!session.locked && (idleExpired || ageExpired)) {
      sessions.delete(id);
      evicted++;
    }
  }

  if (evicted > 0) {
    logger.debug(`Evicted ${evicted} expired session(s), ${sessions.size} remaining`);
  }
}

/**
 * Evict the oldest session to make room when at capacity.
 */
function evictOldestSession(): void {
  let oldestId: string | null = null;
  let oldestTime = Infinity;

  for (const [id, session] of sessions) {
    // Don't evict locked (in-flight) sessions
    if (!session.locked && session.lastUsedAt < oldestTime) {
      oldestTime = session.lastUsedAt;
      oldestId = id;
    }
  }

  if (oldestId) {
    sessions.delete(oldestId);
    logger.debug('Evicted oldest session to make room', { sessionId: oldestId });
  }
}

/**
 * Custom error for concurrent session access.
 */
export class SessionLockedError extends Error {
  constructor(sessionId: string) {
    super(`Session "${sessionId}" is currently in use by another request. Wait for it to complete.`);
    this.name = 'SessionLockedError';
  }
}
