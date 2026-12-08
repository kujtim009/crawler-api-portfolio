import { validateUrl, UrlValidationError, validateRedirectUrl } from '../src/services/url-validator';
import * as dns from 'dns';
import { httpStatusForErrorCode } from '../src/utils/api-response';

jest.mock('dns', () => ({ resolve4: jest.fn(), resolve6: jest.fn(), lookup: jest.fn() }));

describe('URL Validator', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    (dns.lookup as unknown as jest.Mock).mockImplementation((_host, _options, cb) => cb(Object.assign(new Error('DNS unavailable'), { code: 'EREFUSED' })));
    (dns.resolve4 as unknown as jest.Mock).mockImplementation((_host, callback) => callback(null, ['93.184.216.34']));
  });
  describe('validateUrl', () => {
    it('should accept valid HTTPS URLs', async () => {
      const result = await validateUrl('https://example.com/page');
      expect(result.hostname).toBe('example.com');
      expect(result.parsed.protocol).toBe('https:');
      expect(result.pinnedIp).toBe('93.184.216.34');
    });

    it('rejects a hostname with any private IPv4 answer', async () => {
      (dns.resolve4 as unknown as jest.Mock).mockImplementation((_host, callback) => callback(null, ['93.184.216.34', '10.0.0.1']));
      await expect(validateUrl('https://example.com')).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
    });

    it('rejects a private IPv6 fallback answer', async () => {
      (dns.resolve4 as unknown as jest.Mock).mockImplementation((_host, callback) => callback(new Error('No A record')));
      (dns.resolve6 as unknown as jest.Mock).mockImplementation((_host, callback) => callback(null, ['::1']));
      await expect(validateUrl('https://example.com')).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
    });

    it('reports failure when both DNS queries fail', async () => {
      (dns.resolve4 as unknown as jest.Mock).mockImplementation((_host, callback) => callback(Object.assign(new Error('DNS unavailable'), { code: 'EREFUSED' })));
      (dns.resolve6 as unknown as jest.Mock).mockImplementation((_host, callback) => callback(Object.assign(new Error('DNS unavailable'), { code: 'EREFUSED' })));
      await expect(validateUrl('https://example.com')).rejects.toMatchObject({ code: 'DNS_RESOLUTION_FAILED', message: expect.stringContaining('IPv4/A: EREFUSED; IPv6/AAAA: EREFUSED') });
    });


    it('uses the OS resolver after direct DNS refusal and pins its public address', async () => {
      (dns.resolve4 as unknown as jest.Mock).mockImplementation((_h, cb) => cb({code: 'EREFUSED'}));
      (dns.resolve6 as unknown as jest.Mock).mockImplementation((_h, cb) => cb({code: 'EREFUSED'}));
      (dns.lookup as unknown as jest.Mock).mockImplementation((_h, _o, cb) => cb(null, [{address: '93.184.216.34', family: 4}]));
      await expect(validateUrl('https://registry.example.com/')).resolves.toMatchObject({pinnedIp: '93.184.216.34'});
      expect(dns.lookup).toHaveBeenCalledTimes(1);
    });

    it('rejects mixed public/private system resolver answers', async () => {
      (dns.resolve4 as unknown as jest.Mock).mockImplementation((_h, cb) => cb({code: 'EREFUSED'}));
      (dns.resolve6 as unknown as jest.Mock).mockImplementation((_h, cb) => cb({code: 'EREFUSED'}));
      (dns.lookup as unknown as jest.Mock).mockImplementation((_h, _o, cb) => cb(null, [{address: '93.184.216.34', family: 4}, {address: '127.0.0.1', family: 4}]));
      await expect(validateUrl('https://registry.example.com/')).rejects.toMatchObject({code: 'SSRF_BLOCKED'});
    });

    it('bounds a stalled system lookup', async () => {
      jest.useFakeTimers();
      try {
        (dns.resolve4 as unknown as jest.Mock).mockImplementation((_h, cb) => cb({code: 'EREFUSED'}));
        (dns.resolve6 as unknown as jest.Mock).mockImplementation((_h, cb) => cb({code: 'EREFUSED'}));
        (dns.lookup as unknown as jest.Mock).mockImplementation(() => {});
        const check = expect(validateUrl('https://example.com')).rejects.toMatchObject({code:'DNS_RESOLUTION_FAILED', message:expect.stringContaining('system resolver: ETIMEOUT')});
        await jest.advanceTimersByTimeAsync(3000);
        await check;
      } finally { jest.useRealTimers(); }
    });

    it('maps resolver failure to an upstream error, not malformed input', () => {
      expect(httpStatusForErrorCode('DNS_RESOLUTION_FAILED')).toBe(502);
      expect(httpStatusForErrorCode('INVALID_URL')).toBe(400);
    });

    it('accepts IPv4 without requiring IPv6', async () => {
      await expect(validateUrl('https://example.com')).resolves.toMatchObject({ pinnedIp: '93.184.216.34' });
      expect(dns.resolve6).not.toHaveBeenCalled();
    });

    it('falls back from an empty IPv4 answer to public IPv6', async () => {
      (dns.resolve4 as unknown as jest.Mock).mockImplementation((_host, cb) => cb(null, []));
      (dns.resolve6 as unknown as jest.Mock).mockImplementation((_host, cb) => cb(null, ['2606:4700::1111']));
      await expect(validateUrl('https://example.com')).resolves.toMatchObject({ pinnedIp: '2606:4700::1111' });
    });

    it('rejects empty answers instead of returning an undefined pinned IP', async () => {
      (dns.resolve4 as unknown as jest.Mock).mockImplementation((_host, cb) => cb(null, []));
      (dns.resolve6 as unknown as jest.Mock).mockImplementation((_host, cb) => cb(null, []));
      await expect(validateUrl('https://example.com')).rejects.toMatchObject({ code: 'DNS_RESOLUTION_FAILED', message: expect.stringContaining('IPv4/A: ENODATA; IPv6/AAAA: ENODATA') });
    });

    it('should reject HTTP URLs (only HTTPS allowed)', async () => {
      await expect(validateUrl('http://example.com')).rejects.toThrow(UrlValidationError);
      await expect(validateUrl('http://example.com')).rejects.toMatchObject({
        code: 'INVALID_URL',
      });
    });

    it('should reject FTP URLs', async () => {
      await expect(validateUrl('ftp://example.com/file')).rejects.toThrow(UrlValidationError);
    });

    it('should reject URLs with credentials', async () => {
      await expect(validateUrl('https://user:pass@example.com')).rejects.toThrow(UrlValidationError);
    });

    it('should reject invalid URLs', async () => {
      await expect(validateUrl('not-a-url')).rejects.toThrow(UrlValidationError);
    });

    it('should reject empty string', async () => {
      await expect(validateUrl('')).rejects.toThrow(UrlValidationError);
    });

    it('should block private IP ranges (127.x)', async () => {
      await expect(validateUrl('https://127.0.0.1')).rejects.toMatchObject({
        code: 'SSRF_BLOCKED',
      });
    });

    it('should block private IP ranges (10.x)', async () => {
      await expect(validateUrl('https://10.0.0.1')).rejects.toMatchObject({
        code: 'SSRF_BLOCKED',
      });
    });

    it('should block private IP ranges (192.168.x)', async () => {
      await expect(validateUrl('https://192.168.1.1')).rejects.toMatchObject({
        code: 'SSRF_BLOCKED',
      });
    });

    it('should block private IP ranges (172.16.x)', async () => {
      await expect(validateUrl('https://172.16.0.1')).rejects.toMatchObject({
        code: 'SSRF_BLOCKED',
      });
    });

    it('should block metadata endpoint IPs', async () => {
      await expect(validateUrl('https://169.254.169.254')).rejects.toMatchObject({
        code: 'SSRF_BLOCKED',
      });
    });
  });

  describe('validateRedirectUrl', () => {
    it('allows the configured maximum redirect count', () => {
      expect(() => validateRedirectUrl('https://other.example', 'example.com', 5, 5)).not.toThrow();
    });
    it('should allow valid HTTPS redirects', () => {
      expect(() => validateRedirectUrl('https://other.example/page', 'example.com', 0, 5)).not.toThrow();
    });

    it('should reject redirects exceeding max', () => {
      expect(() => validateRedirectUrl('https://other.example', 'example.com', 6, 5)).toThrow();
    });

    it('should reject redirects to private IPs', () => {
      expect(() => validateRedirectUrl('https://127.0.0.1/admin', 'example.com', 0, 5)).toThrow(UrlValidationError);
    });

    it('should reject redirects to non-HTTPS', () => {
      expect(() => validateRedirectUrl('http://example.com', 'example.com', 0, 5)).toThrow(UrlValidationError);
    });
  });
});
