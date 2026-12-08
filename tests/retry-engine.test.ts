import { computeBackoffDelay, parseRetryAfter, isRetryable, withRetry } from '../src/services/retry-engine';

describe('Retry Engine', () => {
  describe('computeBackoffDelay', () => {
    it('should increase delay with attempt number', () => {
      const delays: number[] = [];
      for (let i = 0; i < 5; i++) {
        // Run multiple times to get average (due to jitter)
        const samples = Array.from({ length: 100 }, () =>
          computeBackoffDelay(i, { baseDelayMs: 1000, maxDelayMs: 30000 })
        );
        const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
        delays.push(avg);
      }

      // Each subsequent delay should be roughly double the previous (modulo jitter)
      for (let i = 1; i < delays.length; i++) {
        expect(delays[i]).toBeGreaterThan(delays[i - 1]);
      }
    });

    it('should not exceed maxDelayMs', () => {
      for (let i = 0; i < 100; i++) {
        const delay = computeBackoffDelay(20, { baseDelayMs: 1000, maxDelayMs: 30000 });
        // Max delay * max jitter (1.5) = 45000
        expect(delay).toBeLessThanOrEqual(45000);
      }
    });

    it('should apply jitter (not all same value)', () => {
      const delays = Array.from({ length: 20 }, () =>
        computeBackoffDelay(2, { baseDelayMs: 1000, maxDelayMs: 30000 })
      );
      const unique = new Set(delays);
      expect(unique.size).toBeGreaterThan(1);
    });
  });

  describe('parseRetryAfter', () => {
    it('should parse numeric seconds', () => {
      expect(parseRetryAfter('60')).toBe(60000);
    });

    it('should parse zero seconds', () => {
      expect(parseRetryAfter('0')).toBe(0);
    });

    it('should return null for undefined', () => {
      expect(parseRetryAfter(undefined)).toBeNull();
    });

    it('should parse HTTP date', () => {
      const futureDate = new Date(Date.now() + 5000).toUTCString();
      const result = parseRetryAfter(futureDate);
      expect(result).not.toBeNull();
      expect(result!).toBeGreaterThan(0);
      expect(result!).toBeLessThanOrEqual(6000);
    });
  });

  describe('isRetryable', () => {
    it('should consider 429 retryable', () => {
      expect(isRetryable(429)).toBe(true);
    });

    it('should consider 500 retryable', () => {
      expect(isRetryable(500)).toBe(true);
    });

    it('should consider 502 retryable', () => {
      expect(isRetryable(502)).toBe(true);
    });

    it('should not consider 200 retryable', () => {
      expect(isRetryable(200)).toBe(false);
    });

    it('should not consider 403 retryable', () => {
      expect(isRetryable(403)).toBe(false);
    });

    it('should consider ECONNRESET retryable', () => {
      expect(isRetryable(0, 'ECONNRESET')).toBe(true);
    });
  });

  describe('withRetry', () => {
    it('should return immediately on success', async () => {
      let calls = 0;
      const result = await withRetry(
        async () => { calls++; return 'ok'; },
        () => false,
        { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 100 }
      );
      expect(result).toBe('ok');
      expect(calls).toBe(1);
    });

    it('should retry on failure', async () => {
      let calls = 0;
      const result = await withRetry(
        async () => { calls++; return calls < 3 ? 'fail' : 'ok'; },
        (result) => result === 'fail',
        { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 100 }
      );
      expect(result).toBe('ok');
      expect(calls).toBe(3);
    });

    it('should stop at maxRetries', async () => {
      let calls = 0;
      const result = await withRetry(
        async () => { calls++; return 'fail'; },
        () => true,
        { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 100 }
      );
      expect(result).toBe('fail');
      expect(calls).toBe(3); // initial + 2 retries
    });
  });
});
