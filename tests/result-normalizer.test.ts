import { normalizeResult, isSuccessfulHtml } from '../src/services/result-normalizer';
import { StrategyResult } from '../src/types';

function makeResult(statusCode: number, body: string, headers: Record<string, string> = {}): StrategyResult {
  return {
    success: statusCode >= 200 && statusCode < 300,
    statusCode,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
    body: Buffer.from(body),
    finalUrl: 'https://example.com',
    timings: { dns: 0, connect: 0, ttfb: 0, download: 0, total: 0 },
  };
}

describe('Result Normalizer', () => {
  describe('normalizeResult', () => {
    it('should encode HTML to base64', () => {
      const result = makeResult(200, '<html><body>Hello</body></html>');
      const normalized = normalizeResult(result);
      expect(normalized.htmlBase64).toBeTruthy();
      expect(Buffer.from(normalized.htmlBase64, 'base64').toString()).toBe('<html><body>Hello</body></html>');
    });

    it('should detect charset from content-type', () => {
      const result = makeResult(200, 'test', { 'content-type': 'text/html; charset=iso-8859-1' });
      const normalized = normalizeResult(result);
      expect(normalized.charset).toBe('iso-8859-1');
    });

    it('should default to utf-8', () => {
      const result = makeResult(200, 'test', { 'content-type': 'text/html' });
      const normalized = normalizeResult(result);
      expect(normalized.charset).toBe('utf-8');
    });

    it('should handle empty body', () => {
      const result: StrategyResult = {
        success: true,
        statusCode: 200,
        headers: {},
        body: null,
        finalUrl: 'https://example.com',
        timings: { dns: 0, connect: 0, ttfb: 0, download: 0, total: 0 },
      };
      const normalized = normalizeResult(result);
      expect(normalized.html).toBe('');
      expect(normalized.byteLength).toBe(0);
    });
  });

  describe('isSuccessfulHtml', () => {
    it.each(['application/javascript', 'application/ecmascript', 'application/x-javascript', 'text/javascript'])('accepts JavaScript served as %s', contentType => {
      expect(isSuccessfulHtml(makeResult(200, 'const record = 1;', { 'content-type': contentType }))).toBe(true);
    });

    it.each(['application/pdf', 'application/octet-stream', 'image/png'])('keeps rejecting binary %s', contentType => {
      expect(isSuccessfulHtml(makeResult(200, 'binary fixture', { 'content-type': contentType }))).toBe(false);
    });
    it('should return true for 200 with HTML body', () => {
      const result = makeResult(200, '<html></html>');
      expect(isSuccessfulHtml(result)).toBe(true);
    });

    it('should return false for 404', () => {
      const result = makeResult(404, '<html>Not Found</html>');
      expect(isSuccessfulHtml(result)).toBe(false);
    });

    it('should return false for empty body', () => {
      const result: StrategyResult = {
        success: true,
        statusCode: 200,
        headers: { 'content-type': 'text/html' },
        body: Buffer.from(''),
        finalUrl: 'https://example.com',
        timings: { dns: 0, connect: 0, ttfb: 0, download: 0, total: 0 },
      };
      expect(isSuccessfulHtml(result)).toBe(false);
    });

    it('should return true for JSON content type', () => {
      const result = makeResult(200, '{"key":"value"}', { 'content-type': 'application/json' });
      expect(isSuccessfulHtml(result)).toBe(true);
    });

    it('should return true for an XML sitemap (application/xml)', () => {
      const xml = '<?xml version="1.0" encoding="UTF-8"?><urlset><url><loc>https://example.com/</loc></url></urlset>';
      const result = makeResult(200, xml, { 'content-type': 'application/xml' });
      expect(isSuccessfulHtml(result)).toBe(true);
    });

    it('should return true for a sitemap served as text/xml', () => {
      const xml = '<?xml version="1.0"?><urlset><url><loc>https://example.com/a</loc></url></urlset>';
      const result = makeResult(200, xml, { 'content-type': 'text/xml; charset=utf-8' });
      expect(isSuccessfulHtml(result)).toBe(true);
    });

    it('should return true for an RSS feed (application/rss+xml)', () => {
      const rss = '<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title></channel></rss>';
      const result = makeResult(200, rss, { 'content-type': 'application/rss+xml' });
      expect(isSuccessfulHtml(result)).toBe(true);
    });

    it('should not soft-block a small XML payload containing denial-like words', () => {
      const xml = '<?xml version="1.0"?><note><title>Access Denied</title></note>';
      const result = makeResult(200, xml, { 'content-type': 'application/xml' });
      expect(isSuccessfulHtml(result)).toBe(true);
    });

    it('should return false when a rendered strategy reports an unresolved challenge', () => {
      const result = makeResult(200, '<html><body>Rendered challenge shell</body></html>');
      result.challengeDetected = true;
      expect(isSuccessfulHtml(result)).toBe(false);
    });
  });
});
