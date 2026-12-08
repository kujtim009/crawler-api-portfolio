import 'dotenv/config';
import { generateApiKey } from '../utils/generate-key';

// Generate a unique dashboard key each startup (not exposed externally)
const dashboardApiKey = generateApiKey();

export const config: Record<string, any> = {
  port: parseInt(process.env.PORT || '3000', 10),
  host: process.env.HOST || '127.0.0.1',

  // API auth — user keys from .env + auto-generated dashboard key
  apiKeys: (process.env.API_KEYS || '').split(',').filter(Boolean),
  dashboardApiKey,

  // Dashboard login credentials
  dashboardUser: process.env.DASHBOARD_USER || '',
  dashboardPass: process.env.DASHBOARD_PASS || '',
  dashboardSecret: process.env.DASHBOARD_SECRET || generateApiKey(), // cookie signing secret

  // Rate limiting
  rateLimitWindowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10),
  rateLimitMax: parseInt(process.env.RATE_LIMIT_MAX || '100', 10),
  globalRateLimitMax: parseInt(process.env.GLOBAL_RATE_LIMIT_MAX || '500', 10),

  // Fetch defaults
  defaultTimeoutMs: parseInt(process.env.DEFAULT_TIMEOUT_MS || '15000', 10),
  // Max total budget across all strategies. Hard sites may need several
  // browser/proxy escalations before a working strategy is reached.
  maxBudgetMs: parseInt(process.env.MAX_BUDGET_MS || '600000', 10),
  // Hard HTTP response deadline for /v1/fetch/html. Used only as an absolute
  // floor — the effective deadline is computed per-request as
  // (request budget + apiResponseBufferMs) so the client always waits for the
  // FULL waterfall to finish instead of receiving a premature 504.
  apiResponseTimeoutMs: parseInt(process.env.API_RESPONSE_TIMEOUT_MS || '600000', 10),
  // Safety headroom added on top of the request's total budget to compute the
  // API response deadline. Must be large enough to cover the final strategy's
  // fixed overhead (browser launch/navigation) and BPM proxy retries so the
  // waterfall is never cut off before it naturally completes.
  apiResponseBufferMs: parseInt(process.env.API_RESPONSE_BUFFER_MS || '120000', 10),
  maxResponseBytes: parseInt(process.env.MAX_RESPONSE_BYTES || '5242880', 10), // 5MB
  maxRedirects: parseInt(process.env.MAX_REDIRECTS || '5', 10),

  // Retry
  maxRetries: parseInt(process.env.MAX_RETRIES || '3', 10),
  retryBaseDelayMs: parseInt(process.env.RETRY_BASE_DELAY_MS || '1000', 10),
  retryMaxDelayMs: parseInt(process.env.RETRY_MAX_DELAY_MS || '30000', 10),

  // Circuit breaker
  circuitBreakerThreshold: parseInt(process.env.CB_THRESHOLD || '5', 10),
  circuitBreakerResetMs: parseInt(process.env.CB_RESET_MS || '60000', 10),

  // Renderer
  rendererTimeoutMs: parseInt(process.env.RENDERER_TIMEOUT_MS || '60000', 10),
  rendererMaxConcurrency: parseInt(process.env.RENDERER_MAX_CONCURRENCY || '3', 10),

  // SSRF: blocked IP ranges (private/reserved)
  blockedIpCidrs: [
    '10.0.0.0/8',
    '172.16.0.0/12',
    '192.168.0.0/16',
    '127.0.0.0/8',
    '169.254.0.0/16',
    '0.0.0.0/8',
    '::1/128',
    'fc00::/7',
    'fe80::/10',
  ],

  // Session management
  sessionTtlMs: parseInt(process.env.SESSION_TTL_MS || '1800000', 10),          // 30 min inactivity
  sessionMaxAgeMs: parseInt(process.env.SESSION_MAX_AGE_MS || '86400000', 10), // 24 hours absolute
  sessionMaxCount: parseInt(process.env.SESSION_MAX_COUNT || '1000', 10),      // Max concurrent sessions

  // Response cache
  cacheEnabled: process.env.CACHE_ENABLED !== 'false',  // default: true
  cacheDefaultTtlMs: parseInt(process.env.CACHE_DEFAULT_TTL_MS || '604800000', 10),  // 7 days
  cacheMaxTtlMs: parseInt(process.env.CACHE_MAX_TTL_MS || '1209600000', 10),          // 14 days
  cacheEvictionIntervalMs: parseInt(process.env.CACHE_EVICTION_INTERVAL_MS || '600000', 10), // 10 min

  residentialProxyProvider: process.env.RESIDENTIAL_PROXY_PROVIDER || 'brightdata',
  decodoCountry: (process.env.DECODO_COUNTRY ?? 'us').toLowerCase(),
  decodoSessionMinutes: Number(process.env.DECODO_SESSION_MINUTES || '30'),

  // Datacenter and legacy residential endpoints — Bright Data Proxy Manager.
  // BPM runs locally and handles auth, rotation, retry rules, and IP banning.
  // Our code just points to BPM_HOST:port — no credentials needed.
  bpmHost: process.env.BPM_HOST || '',
  // Optional country label for the configured proxy
  bpmCountry: (process.env.BPM_COUNTRY || 'us').toLowerCase(),
  // Data center proxy — fast & cheap, first proxy escalation (BPM port 24002)
  proxyDcPort: parseInt(process.env.BPM_DC_PORT || '24002', 10),
  // Residential proxy — optional provider endpoint (BPM port 24000, rotating)
  proxyResidentialPort: parseInt(process.env.BPM_RES_PORT || '24000', 10),
  // Computed full proxy URLs (set at startup, no auth needed for BPM)
  get proxyDc(): string {
    // Optional authenticated endpoint; browser strategies isolate credentials
    // through the loopback proxy bridge rather than origin authentication.
    if (process.env.DATACENTER_PROXY_URL) return process.env.DATACENTER_PROXY_URL;
    const host = config.bpmHost;
    const port = config.proxyDcPort;
    return host && port ? `http://${host}:${port}` : '';
  },
  get proxyResidential(): string {
    const host = config.bpmHost;
    const port = config.proxyResidentialPort;
    return host && port ? `http://${host}:${port}` : '';
  },
  // Optional sticky-IP BPM ports. Configure a dedicated BPM port with a long/sticky
  // session (one held IP) and point these at it. When set, requests carrying a
  // session_id are routed through the sticky port so the session keeps the SAME
  // exit IP across requests; non-session traffic keeps using the rotating ports.
  // When unset, session requests fall back to the rotating ports (no IP pinning).
  proxyDcStickyPort: process.env.BPM_DC_STICKY_PORT ? parseInt(process.env.BPM_DC_STICKY_PORT, 10) : null,
  proxyResidentialStickyPort: process.env.BPM_RES_STICKY_PORT ? parseInt(process.env.BPM_RES_STICKY_PORT, 10) : null,
  get proxyDcSticky(): string {
    const host = config.bpmHost;
    const port = config.proxyDcStickyPort;
    return host && port ? `http://${host}:${port}` : '';
  },
  get proxyResidentialSticky(): string {
    const host = config.bpmHost;
    const port = config.proxyResidentialStickyPort;
    return host && port ? `http://${host}:${port}` : '';
  },
  // Proxy TLS verification (set to false for BPM's SSL analyzing with self-signed certs)
  proxyRejectUnauthorized: process.env.PROXY_REJECT_UNAUTHORIZED !== 'false',

  // Allowed schemes
  allowedSchemes: ['https'],

  // Data retention
  logRetentionDays: parseInt(process.env.LOG_RETENTION_DAYS || '30', 10),
  domainIntelRetentionDays: parseInt(process.env.DOMAIN_INTEL_RETENTION_DAYS || '90', 10),
  retentionCheckIntervalMs: parseInt(process.env.RETENTION_CHECK_INTERVAL_MS || '3600000', 10), // 1 hour

  // PostgreSQL
  databaseUrl: process.env.DATABASE_URL || 'postgresql://localhost:5432/crawler',
  dbPoolMin: parseInt(process.env.DB_POOL_MIN || '2', 10),
  dbPoolMax: parseInt(process.env.DB_POOL_MAX || '10', 10),

  logLevel: process.env.LOG_LEVEL || 'info',
};

// ---------------------------------------------------------------------------
// Config metadata — descriptions, types, groups, and editability
// ---------------------------------------------------------------------------

export interface ConfigMeta {
  key: string;
  label: string;
  description: string;
  group: string;
  type: 'number' | 'string' | 'readonly';
  unit?: string;
}

export const CONFIG_META: ConfigMeta[] = [
  // --- Rate Limiting ---
  {
    key: 'rateLimitWindowMs',
    label: 'Rate Limit Window',
    description: 'Time window (in ms) over which API request rate is measured. All requests from the same IP within this window count toward the limit.',
    group: 'Rate Limiting',
    type: 'number',
    unit: 'ms',
  },
  {
    key: 'rateLimitMax',
    label: 'Per-Client Max Requests',
    description: 'Maximum number of API requests allowed per API key (or IP) within the rate limit window. Exceeding this returns HTTP 429 (QUOTA_EXCEEDED).',
    group: 'Rate Limiting',
    type: 'number',
  },
  {
    key: 'globalRateLimitMax',
    label: 'Global Max Requests',
    description: 'Absolute maximum number of requests the server will accept from ALL clients combined within the rate limit window. Protects against distributed bursts. Exceeding this returns HTTP 429 (SERVER_BUSY).',
    group: 'Rate Limiting',
    type: 'number',
  },

  // --- Fetch Defaults ---
  {
    key: 'defaultTimeoutMs',
    label: 'Default Timeout',
    description: 'Default timeout for a single HTTP fetch attempt (one strategy try). If the target server does not respond within this time, the attempt fails.',
    group: 'Fetch Defaults',
    type: 'number',
    unit: 'ms',
  },
  {
    key: 'maxBudgetMs',
    label: 'Max Total Budget',
    description: 'Maximum total time allowed across ALL strategy attempts for a single request. Once exceeded, no more strategies are tried.',
    group: 'Fetch Defaults',
    type: 'number',
    unit: 'ms',
  },
  {
    key: 'apiResponseTimeoutMs',
    label: 'API Response Timeout (floor)',
    description: 'Absolute floor for the /v1/fetch/html response deadline. The effective deadline is (request budget + API Response Buffer); this floor only applies when that sum is smaller. The client always waits for the full waterfall to finish.',
    group: 'Fetch Defaults',
    type: 'number',
    unit: 'ms',
  },
  {
    key: 'apiResponseBufferMs',
    label: 'API Response Buffer',
    description: 'Safety headroom added on top of the request budget to compute the API response deadline. Covers the final strategy\u2019s browser launch/navigation overhead and proxy retries so the waterfall is never cut off by a premature 504. Increase if you see TIMEOUT errors while the backend is still working.',
    group: 'Fetch Defaults',
    type: 'number',
    unit: 'ms',
  },
  {
    key: 'maxResponseBytes',
    label: 'Max Response Size',
    description: 'Maximum HTML response body size in bytes. Responses larger than this are truncated. Default is 5 MB.',
    group: 'Fetch Defaults',
    type: 'number',
    unit: 'bytes',
  },
  {
    key: 'maxRedirects',
    label: 'Max Redirects',
    description: 'Maximum number of HTTP redirects (301/302/307/308) to follow before the request is considered failed.',
    group: 'Fetch Defaults',
    type: 'number',
  },

  // --- Retry Engine ---
  {
    key: 'maxRetries',
    label: 'Max Retries',
    description: 'How many times to retry a failed strategy before escalating to the next one in the waterfall.',
    group: 'Retry Engine',
    type: 'number',
  },
  {
    key: 'retryBaseDelayMs',
    label: 'Retry Base Delay',
    description: 'Initial delay before the first retry. Subsequent retries use jittered exponential backoff (delay doubles each time with random jitter).',
    group: 'Retry Engine',
    type: 'number',
    unit: 'ms',
  },
  {
    key: 'retryMaxDelayMs',
    label: 'Retry Max Delay',
    description: 'Maximum delay cap between retries. Backoff will never exceed this value, even after many retries.',
    group: 'Retry Engine',
    type: 'number',
    unit: 'ms',
  },

  // --- Circuit Breaker ---
  {
    key: 'circuitBreakerThreshold',
    label: 'Failure Threshold',
    description: 'Number of consecutive failures on a specific domain+strategy combination before the circuit "opens" and that combo is temporarily disabled.',
    group: 'Circuit Breaker',
    type: 'number',
  },
  {
    key: 'circuitBreakerResetMs',
    label: 'Reset Timeout',
    description: 'How long (in ms) the circuit stays open before transitioning to half-open and allowing a single probe request to check recovery.',
    group: 'Circuit Breaker',
    type: 'number',
    unit: 'ms',
  },

  // --- Browser Renderer ---
  {
    key: 'rendererTimeoutMs',
    label: 'Renderer Timeout',
    description: 'Maximum time to wait for a browser page to load.',
    group: 'Browser Renderer',
    type: 'number',
    unit: 'ms',
  },
  {
    key: 'rendererMaxConcurrency',
    label: 'Max Concurrent Browsers',
    description: 'Maximum number of simultaneous browser pages allowed. Limits RAM and CPU usage. Requests exceeding this fail immediately with a concurrency error.',
    group: 'Browser Renderer',
    type: 'number',
  },

  // --- Sessions ---
  {
    key: 'sessionTtlMs',
    label: 'Session Idle TTL',
    description: 'Time (in ms) a session can remain idle before it is evicted. A session is "idle" when no requests use it. Default: 30 minutes.',
    group: 'Sessions',
    type: 'number',
    unit: 'ms',
  },
  {
    key: 'sessionMaxAgeMs',
    label: 'Session Max Age',
    description: 'Absolute maximum lifetime (in ms) of a session, regardless of activity. After this, the session is evicted and a new one must be created. Default: 24 hours.',
    group: 'Sessions',
    type: 'number',
    unit: 'ms',
  },
  {
    key: 'sessionMaxCount',
    label: 'Max Concurrent Sessions',
    description: 'Maximum number of sessions held in memory. When exceeded, the oldest idle session is evicted to make room.',
    group: 'Sessions',
    type: 'number',
  },

  // --- Response Cache ---
  {
    key: 'cacheDefaultTtlMs',
    label: 'Cache Default TTL',
    description: 'Default time-to-live (in ms) for cached responses. Clients can override per-request up to the max TTL. Default: 7 days.',
    group: 'Response Cache',
    type: 'number',
    unit: 'ms',
  },
  {
    key: 'cacheMaxTtlMs',
    label: 'Cache Max TTL',
    description: 'Maximum allowed TTL (in ms) for cached responses. Client-requested TTLs exceeding this are clamped. Default: 14 days.',
    group: 'Response Cache',
    type: 'number',
    unit: 'ms',
  },
  {
    key: 'cacheEvictionIntervalMs',
    label: 'Cache Eviction Interval',
    description: 'How often (in ms) the background job runs to delete expired cache entries. Default: 10 minutes.',
    group: 'Response Cache',
    type: 'number',
    unit: 'ms',
  },

  // --- Read-only ---
  { key: 'residentialProxyProvider', label: 'Residential Proxy Provider',
    description: 'Provider used by residential retry stages. Change consistently on the API and workers, then restart after draining.', group: 'Proxy', type: 'readonly' },
  { key: 'decodoCountry', label: 'Decodo Exit Country',
    description: 'Residential exit country configured through DECODO_COUNTRY.', group: 'Proxy', type: 'readonly' },
  { key: 'decodoSessionMinutes', label: 'Decodo Sticky Minutes',
    description: 'Requested sticky exit duration. Availability of the exit is controlled by the provider.', group: 'Proxy', type: 'readonly' },
  {
    key: 'port',
    label: 'Server Port',
    description: 'TCP port the API server listens on. Requires a restart to change (set via PORT env var).',
    group: 'Server',
    type: 'readonly',
  },
  {
    key: 'allowedSchemes',
    label: 'Allowed URL Schemes',
    description: 'Only these URL schemes are accepted. HTTP is blocked to prevent cleartext credential leakage through proxies.',
    group: 'Server',
    type: 'readonly',
  },
  {
    key: 'logLevel',
    label: 'Log Level',
    description: 'Logging verbosity level (error, warn, info, debug). Requires a restart to change (set via LOG_LEVEL env var).',
    group: 'Server',
    type: 'readonly',
  },
];

// Set of config keys that can be updated at runtime
const EDITABLE_KEYS = new Set(
  CONFIG_META.filter(m => m.type !== 'readonly').map(m => m.key)
);

// Safety bounds for numeric config values to prevent misconfiguration
const CONFIG_BOUNDS: Record<string, { min?: number; max?: number }> = {
  rateLimitWindowMs: { min: 1000, max: 3600000 },
  rateLimitMax: { min: 1, max: 10000 },
  globalRateLimitMax: { min: 1, max: 50000 },
  defaultTimeoutMs: { min: 1000, max: 120000 },
  maxBudgetMs: { min: 5000, max: 600000 },
  apiResponseTimeoutMs: { min: 5000, max: 600000 },
  apiResponseBufferMs: { min: 5000, max: 600000 },
  maxResponseBytes: { min: 1024, max: 52428800 },         // 1KB - 50MB
  maxRedirects: { min: 0, max: 20 },
  maxRetries: { min: 0, max: 10 },
  retryBaseDelayMs: { min: 100, max: 30000 },
  retryMaxDelayMs: { min: 1000, max: 120000 },
  circuitBreakerThreshold: { min: 1, max: 50 },
  circuitBreakerResetMs: { min: 5000, max: 600000 },
  rendererTimeoutMs: { min: 5000, max: 120000 },
  rendererMaxConcurrency: { min: 1, max: 20 },
  sessionTtlMs: { min: 60000, max: 86400000 },
  sessionMaxAgeMs: { min: 300000, max: 604800000 },       // 5min - 7days
  sessionMaxCount: { min: 1, max: 10000 },
  cacheDefaultTtlMs: { min: 0, max: 2592000000 },         // 0 - 30 days
  cacheMaxTtlMs: { min: 0, max: 2592000000 },
  cacheEvictionIntervalMs: { min: 10000, max: 3600000 },
};

/**
 * Update config values at runtime. Only keys listed in CONFIG_META
 * as editable (type !== 'readonly') are accepted.
 * Returns the list of keys that were actually updated.
 */
export function updateConfig(updates: Record<string, any>): string[] {
  const updated: string[] = [];
  for (const [key, value] of Object.entries(updates)) {
    if (!EDITABLE_KEYS.has(key)) continue;
    const meta = CONFIG_META.find(m => m.key === key);
    if (!meta) continue;

    if (meta.type === 'number') {
      const num = Number(value);
      if (isNaN(num) || num < 0) continue;
      const bounds = CONFIG_BOUNDS[key];
      if (bounds) {
        if (bounds.min !== undefined && num < bounds.min) continue;
        if (bounds.max !== undefined && num > bounds.max) continue;
      }
      config[key] = num;
    } else if (meta.type === 'string') {
      config[key] = String(value);
    }
    updated.push(key);
  }
  return updated;
}
