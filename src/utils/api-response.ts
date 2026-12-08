import { Request, Response } from 'express';
import { ErrorCode, FetchErrorResponse, FetchResponse } from '../types';

export function httpStatusForErrorCode(code: ErrorCode | string): number {
  switch (code) {
    case 'INVALID_URL':
    case 'INVALID_REQUEST':
      return 400;
    case 'AUTH_REQUIRED':
      return 401;
    case 'SSRF_BLOCKED':
    case 'CHALLENGE_DETECTED':
    case 'CHALLENGE_DETECTED_POLICY_BLOCK':
      return 403;
    case 'METHOD_NOT_ALLOWED':
      return 405;
    case 'NOT_FOUND':
      return 404;
    case 'PAYLOAD_TOO_LARGE':
      return 413;
    case 'UNSUPPORTED_MEDIA_TYPE':
      return 415;
    case 'RATE_LIMITED_RETRY_SCHEDULED':
    case 'QUOTA_EXCEEDED':
    case 'SERVER_BUSY':
      return 429;
    case 'TIMEOUT':
      return 504;
    case 'FAILED_WITHIN_BUDGET':
    case 'ACCESS_DENIED':
    case 'DNS_RESOLUTION_FAILED':
      return 502;
    default:
      return 500;
  }
}

export function httpStatusForFetchResponse(result: FetchResponse): number {
  if ('html' in result) return 200;
  return httpStatusForErrorCode(result.error.code);
}

export function sendJsonError(
  res: Response,
  status: number,
  code: ErrorCode | string,
  message: string,
  extra?: Partial<FetchErrorResponse>
): void {
  res.setHeader('X-FGX-Response', 'app-json');
  res.status(status).type('application/json').json({
    ...(extra || {}),
    error: {
      code,
      message,
    },
  });
}

export function isApiRequest(req: Request): boolean {
  return req.path.startsWith('/v1/') || req.path.startsWith('/api/');
}

export function classifyExpressError(err: any): { status: number; code: string; message: string } {
  const status = Number(err?.status || err?.statusCode || 500);
  const type = String(err?.type || '');

  if (type === 'entity.parse.failed' || err instanceof SyntaxError) {
    return {
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'Request body must be valid JSON.',
    };
  }

  if (type === 'entity.too.large' || status === 413) {
    return {
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request body exceeds the maximum allowed size.',
    };
  }

  if (type === 'encoding.unsupported' || status === 415) {
    return {
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: 'Request body encoding or media type is not supported.',
    };
  }

  if (type === 'request.aborted') {
    return {
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'Request body was aborted before it could be read.',
    };
  }

  if (status >= 400 && status < 500) {
    return {
      status,
      code: 'INVALID_REQUEST',
      message: err?.message || 'Invalid request.',
    };
  }

  return {
    status: 500,
    code: 'INTERNAL_ERROR',
    message: 'An internal error occurred.',
  };
}
