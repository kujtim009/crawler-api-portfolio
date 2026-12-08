import winston from 'winston';
import { config } from '../config';
import { redact } from './redact';

/** Safely extract a human-readable message from any thrown value. */
export function errMsg(err: unknown): string {
  if (err instanceof AggregateError) {
    const subs = err.errors.map((e: any) => errMsg(e)).join('; ');
    return `AggregateError: [${subs}]`;
  }
  if (err instanceof Error) return redact(err.message || err.name);
  if (typeof err === 'string') return redact(err);
  try { return redact(JSON.stringify(err)); } catch { return redact(String(err)); }
}

export const logger = winston.createLogger({
  level: config.logLevel,
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  defaultMeta: { service: 'fgx-crawler-api' },
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.printf(({ timestamp, level, message, ...meta }) => {
          const metaStr = Object.keys(meta).length > 1 ? ` ${JSON.stringify(meta)}` : '';
          return redact(`${timestamp} [${level}]: ${message}${metaStr}`);
        })
      ),
    }),
  ],
});
