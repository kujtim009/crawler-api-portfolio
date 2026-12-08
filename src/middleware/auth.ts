import { Request, Response, NextFunction } from 'express';
import { config } from '../config';
import { logger } from '../utils/logger';

export function apiKeyAuth(req: Request, res: Response, next: NextFunction): void {
  const apiKey = req.headers['x-api-key'] as string | undefined;

  if (!apiKey) {
    res.status(401).json({
      error: {
        code: 'AUTH_REQUIRED',
        message: 'Missing X-API-Key header.',
      },
    });
    return;
  }

  if (!config.apiKeys.includes(apiKey) && apiKey !== config.dashboardApiKey) {
    logger.warn('Invalid API key attempt', { ip: req.ip });
    res.status(401).json({
      error: {
        code: 'AUTH_REQUIRED',
        message: 'Invalid API key.',
      },
    });
    return;
  }

  next();
}
