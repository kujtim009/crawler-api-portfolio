import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { config } from '../config';

const IS_PRODUCTION = process.env.NODE_ENV === 'production';

const COOKIE_NAME = 'fgx_dash';
const COOKIE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Create an HMAC-signed token for the dashboard session.
 */
function createToken(username: string, expiresAt: number): string {
  const payload = `${username}:${expiresAt}`;
  const hmac = crypto.createHmac('sha256', config.dashboardSecret).update(payload).digest('hex');
  return Buffer.from(`${payload}:${hmac}`).toString('base64');
}

/**
 * Verify an HMAC-signed token. Returns the username if valid, null otherwise.
 */
function verifyToken(token: string): string | null {
  try {
    const decoded = Buffer.from(token, 'base64').toString('utf-8');
    const parts = decoded.split(':');
    if (parts.length !== 3) return null;

    const [username, expiresAtStr, signature] = parts;
    const expiresAt = parseInt(expiresAtStr, 10);

    if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) return null;

    const expectedPayload = `${username}:${expiresAt}`;
    const expectedHmac = crypto.createHmac('sha256', config.dashboardSecret).update(expectedPayload).digest('hex');

    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedHmac))) return null;

    return username;
  } catch {
    return null;
  }
}

/**
 * Parse a specific cookie value from the Cookie header.
 */
function getCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  const match = header.split(';').map(c => c.trim()).find(c => c.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.substring(name.length + 1)) : undefined;
}

/**
 * Middleware that protects dashboard routes.
 * If the request has a valid signed cookie, it passes through.
 * Otherwise, it redirects to /login (for page requests) or returns 401 (for API requests).
 */
export function dashboardAuth(req: Request, res: Response, next: NextFunction): void {
  const token = getCookie(req, COOKIE_NAME);
  if (token && verifyToken(token)) {
    next();
    return;
  }

  // API requests get 401 JSON, page requests get redirected to login.
  // Use req.originalUrl because when mounted via app.use('/api/dashboard', ...),
  // req.path is relative to the mount point (e.g. '/stats' not '/api/dashboard/stats').
  if (req.originalUrl.startsWith('/api/')) {
    res.status(401).json({ error: 'Authentication required' });
  } else {
    res.redirect('/login');
  }
}

/**
 * POST /login — validates credentials, sets signed cookie, redirects to dashboard.
 */
export function handleLogin(req: Request, res: Response): void {
  const { username, password } = req.body || {};

  if (!config.dashboardUser || !config.dashboardPass) {
    res.status(503).send('Set DASHBOARD_USER and DASHBOARD_PASS to enable dashboard login.');
    return;
  }

  // Use timing-safe comparison to prevent timing attacks on credentials
  const usernameMatch = username && typeof username === 'string'
    && Buffer.byteLength(username) === Buffer.byteLength(config.dashboardUser)
    && crypto.timingSafeEqual(Buffer.from(username), Buffer.from(config.dashboardUser));
  const passwordMatch = password && typeof password === 'string'
    && Buffer.byteLength(password) === Buffer.byteLength(config.dashboardPass)
    && crypto.timingSafeEqual(Buffer.from(password), Buffer.from(config.dashboardPass));

  if (usernameMatch && passwordMatch) {
    const expiresAt = Date.now() + COOKIE_MAX_AGE_MS;
    const token = createToken(username, expiresAt);

    const securePart = IS_PRODUCTION ? ' Secure;' : '';
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict;${securePart} Max-Age=${Math.floor(COOKIE_MAX_AGE_MS / 1000)}`);
    res.redirect('/dashboard');
  } else {
    res.redirect('/login?error=1');
  }
}

/**
 * GET /logout — clears the cookie and redirects to login.
 */
export function handleLogout(_req: Request, res: Response): void {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
  res.redirect('/login');
}
