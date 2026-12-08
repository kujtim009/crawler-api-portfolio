import { validateResidentialProxy } from './services/residential-proxy';
import express from 'express';
import path from 'path';
import fs from 'fs';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import { config } from './config';
import { logger, errMsg } from './utils/logger';
import { apiKeyAuth } from './middleware/auth';
import { dashboardAuth, handleLogin, handleLogout } from './middleware/dashboard-auth';
import { fetchRouter } from './routes/fetch';
import { dashboardRouter } from './routes/dashboard';
import { closePlaywrightBrowsers } from './strategies/playwright-fetch';
import { initDatabase, closeDatabase } from './services/database';
import { initDomainIntelligence } from './services/domain-intelligence';
import { startSessionEviction, stopSessionEviction } from './services/session-store';
import { startCacheEviction, stopCacheEviction } from './services/response-cache';
import { startRetentionCleanup, stopRetentionCleanup } from './services/request-log';
import { getGlobalInFlight } from './services/orchestrator';
import { classifyExpressError, isApiRequest, sendJsonError } from './utils/api-response';
import { initDistributed, distributedEnabled, clusterStatus } from './services/distributed';

const app = express();

// Mark API responses before any middleware can reject the request. If a client
// sees a /v1 or /api response without this header, it did not come from Express.
app.use((req, res, next) => {
  if (isApiRequest(req)) {
    res.setHeader('X-FGX-Response', 'app-json');
  }
  next();
});

// Security headers (relaxed CSP for dashboard)
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:"],
      upgradeInsecureRequests: null,
    },
  },
  hsts: false,
}));

// CORS
app.use(cors());

// Compression
app.use(compression());

// Body parsing with size limit
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));

// Global rate limiter — absolute cap across ALL clients combined
const globalLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  max: config.globalRateLimitMax,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    sendJsonError(res, 429, 'SERVER_BUSY', 'Server is at capacity. Please try again shortly.');
  },
  keyGenerator: () => 'global',  // Single bucket for ALL requests
  validate: { xForwardedForHeader: false, default: true },
});
app.use(globalLimiter);

// Per-client rate limiter — keyed by API key (or IP for unauthenticated)
const perClientLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  max: config.rateLimitMax,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    sendJsonError(res, 429, 'QUOTA_EXCEEDED', 'Too many requests. Please slow down.');
  },
  keyGenerator: (req) => {
    const apiKey = req.headers['x-api-key'] as string | undefined;
    if (apiKey) return apiKey;
    return req.ip || 'unknown';
  },
  validate: { xForwardedForHeader: false, default: true, keyGeneratorIpFallback: false },
});
app.use(perClientLimiter);

// Serve static assets from public directory (favicon, etc.)
app.use(express.static(path.join(__dirname, 'public')));

// --- Login / Logout (unauthenticated) ---
const loginHtmlPath = path.join(__dirname, 'public', 'login.html');
app.get('/login', (_req, res) => {
  res.type('html').send(fs.readFileSync(loginHtmlPath, 'utf-8'));
});
app.post('/login', handleLogin);
app.get('/logout', handleLogout);

// --- API Docs (unauthenticated) ---
const docsHtmlPath = path.join(__dirname, 'public', 'docs.html');
app.get('/docs', (_req, res) => {
  res.type('html').send(fs.readFileSync(docsHtmlPath, 'utf-8'));
});

// --- Dashboard (protected by login) ---
const dashboardHtmlPath = path.join(__dirname, 'public', 'dashboard.html');
let dashboardHtmlCache: string | null = null;

app.get('/dashboard', dashboardAuth, (_req, res) => {
  if (!dashboardHtmlCache) {
    const raw = fs.readFileSync(dashboardHtmlPath, 'utf-8');
    dashboardHtmlCache = raw.replace(
      '%%DASHBOARD_API_KEY%%',
      config.dashboardApiKey
    );
  }
  res.type('html').send(dashboardHtmlCache);
});
// Redirect root to dashboard
app.get('/', (_req, res) => {
  res.redirect('/dashboard');
});

// Health check — no auth required (for load balancers / monitoring)
app.get('/health', async (_req, res) => {
  let dbOk = false;
  try {
    const { getPool } = await import('./services/database');
    await getPool().query('SELECT 1');
    dbOk = true;
  } catch { /* DB down */ }

  let workersReady = true;
  let inFlight = getGlobalInFlight();
  let queued = 0;
  if (distributedEnabled()) {
    try {
      const fleet = await clusterStatus();
      workersReady = fleet.workers.some((w: any) => w.online && w.desired === 'running');
      inFlight = fleet.jobs.find((j: any) => j.state === 'running')?.count || 0;
      queued = fleet.jobs.find((j: any) => j.state === 'queued')?.count || 0;
    }
    catch { workersReady = false; }
  }
  const status = dbOk && workersReady ? 'healthy' : 'degraded';
  const httpStatus = status === 'healthy' ? 200 : 503;
  res.status(httpStatus).json({
    status,
    database: dbOk ? 'connected' : 'unavailable',
    uptime_seconds: Math.floor(process.uptime()),
    in_flight: inFlight,
    queued,
    execution: distributedEnabled() ? 'distributed' : 'local',
    workers_ready: workersReady,
  });
});

// Protect dashboard API routes
app.use('/api/dashboard', dashboardAuth);
app.use(dashboardRouter);

// Authenticated API routes
app.use(apiKeyAuth);
app.use(fetchRouter);

// 404 handler
app.use((_req, res) => {
  res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: 'Endpoint not found.',
    },
  });
});

// Error handler
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (res.headersSent) return;
  const classified = classifyExpressError(err);
  if (classified.status >= 500) {
    logger.error('Unhandled error', { error: err.message, stack: err.stack });
  } else {
    logger.warn('Request rejected', { code: classified.code, status: classified.status, error: err.message });
  }
  sendJsonError(res, classified.status, classified.code, classified.message);
});

// Start server
async function start() {
  validateResidentialProxy();
  try {
    await initDatabase();
    await initDomainIntelligence();
    await initDistributed();
    logger.info('Database connected and initialized (with domain intelligence)');
  } catch (err) {
    logger.error('Failed to initialize database', { error: errMsg(err) });
    logger.warn('Server starting without database — logs will not be persisted');
  }

  startSessionEviction();
  startCacheEviction();
  startRetentionCleanup();

  const server = app.listen(config.port, config.host, () => {
    logger.info(`Crawler API running on ${config.host}:${config.port}`);
    logger.info(`Dashboard: http://localhost:${config.port}/dashboard`);
  });

  return server;
}

let serverInstance: ReturnType<typeof app.listen>;
if (require.main === module) {
  start().then(s => { serverInstance = s; });
}

// Graceful shutdown
async function shutdown(signal: string) {
  logger.info(`${signal} received, shutting down gracefully...`);
  if (serverInstance) {
    serverInstance.close(async () => {
      stopSessionEviction();
      stopCacheEviction();
      stopRetentionCleanup();
      await closePlaywrightBrowsers();
      await closeDatabase();
      logger.info('Server closed');
      process.exit(0);
    });
  }

  // Force exit after 10s
  setTimeout(() => {
    logger.error('Forced shutdown after timeout');
    process.exit(1);
  }, 10000);
}

if (require.main === module) {
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

export { app, start };
