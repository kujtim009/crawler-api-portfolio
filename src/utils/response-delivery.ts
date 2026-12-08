import type { Request, Response } from 'express';
import { logger } from './logger';

/** Observe the origin socket lifecycle, not receipt by the end client. */
export function observeResponseDelivery(req: Request, res: Response): (traceId: string, jsonBytes: number) => void {
  const started = Date.now();
  const rawRay = req.headers['cf-ray'];
  const cfRay = typeof rawRay === 'string' && /^[a-f0-9]{16,32}(?:-[A-Za-z0-9]{3,8})?$/.test(rawRay) ? rawRay : undefined;
  let traceId: string | undefined;
  let jsonBytes: number | undefined;
  let settled = false;
  const record = (finished: boolean) => {
    if (settled) return;
    settled = true;
    res.off('finish', finish);
    res.off('close', close);
    const fields = {
      traceId, cfRay, httpStatus: res.statusCode, headersSent: res.headersSent,
      writableFinished: res.writableFinished, jsonBytes,
      contentEncoding: res.getHeader('content-encoding') || 'identity',
      elapsed: Date.now() - started,
    };
    if (finished) logger.info('Fetch response finished at origin', fields);
    else logger.warn('Fetch response closed before finish', fields);
  };
  const finish = () => record(true);
  const close = () => record(false);
  res.once('finish', finish);
  res.once('close', close);
  return (id, bytes) => {
    traceId = id;
    jsonBytes = bytes;
    res.setHeader('X-FGX-Trace-Id', id);
  };
}
