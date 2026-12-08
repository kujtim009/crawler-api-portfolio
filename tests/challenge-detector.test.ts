import { detectChallenge, looksLikeInteractiveChallenge } from '../src/services/challenge-detector';
import { StrategyResult } from '../src/types';

function makeResult(statusCode: number, body: string): StrategyResult {
  return {
    success: statusCode >= 200 && statusCode < 300,
    statusCode,
    headers: { 'content-type': 'text/html' },
    body: Buffer.from(body),
    finalUrl: 'https://example.com',
    timings: { dns: 0, connect: 0, ttfb: 0, download: 0, total: 0 },
  };
}

describe('Challenge Detector', () => {
  it('should detect Cloudflare challenge', () => {
    const result = makeResult(403, '<html><head><title>Attention Required! | Cloudflare</title></head><body>cf-browser-verification</body></html>');
    const detection = detectChallenge(result);
    expect(detection.isChallenge).toBe(true);
  });

  it('should detect CAPTCHA', () => {
    const result = makeResult(403, '<html><body><div class="g-recaptcha"></div></body></html>');
    const detection = detectChallenge(result);
    expect(detection.isChallenge).toBe(true);
    expect(detection.type).toBe('captcha');
  });

  it('should detect bot detection interstitial', () => {
    const result = makeResult(403, '<html><body>Please verify you are a human</body></html>');
    const detection = detectChallenge(result);
    expect(detection.isChallenge).toBe(true);
    expect(detection.type).toBe('bot_detection');
  });

  it('should not flag normal 200 pages', () => {
    const result = makeResult(200, '<html><head><title>Example</title></head><body><h1>Hello World</h1><p>This is a normal page with enough content to not trigger challenge detection.</p></body></html>');
    const detection = detectChallenge(result);
    expect(detection.isChallenge).toBe(false);
  });

  it('should detect 403 with small body as potential block', () => {
    const result = makeResult(403, 'Forbidden');
    const detection = detectChallenge(result);
    expect(detection.isChallenge).toBe(true);
    expect(detection.type).toBe('access_denied');
  });

  it('should work with looksLikeInteractiveChallenge helper', () => {
    const challenge = makeResult(403, '<html><body>cf-browser-verification challenge</body></html>');
    expect(looksLikeInteractiveChallenge(challenge)).toBe(true);

    const normal = makeResult(200, '<html><body><h1>Normal page with lots of content here</h1></body></html>');
    expect(looksLikeInteractiveChallenge(normal)).toBe(false);
  });

  it('should honor strategy-level unresolved challenge signals on rendered 200 pages', () => {
    const result = makeResult(200, '<html><body><main>Rendered challenge shell</main></body></html>');
    result.challengeDetected = true;

    const detection = detectChallenge(result);
    expect(detection.isChallenge).toBe(true);
    expect(detection.confidence).toBeGreaterThanOrEqual(0.9);
    expect(looksLikeInteractiveChallenge(result)).toBe(true);
  });

  // --- False positive prevention tests ---

  it('should NOT flag 200 page with only incidental captcha reference', () => {
    // A BBB-style page under 15KB that mentions "captcha" in a form or policy text
    const result = makeResult(200, '<html><body><h1>Business Profile</h1><p>Contact us</p><div class="g-recaptcha" data-sitekey="abc"></div><p>We use captcha to prevent spam.</p></body></html>');
    const detection = detectChallenge(result);
    expect(detection.isChallenge).toBe(false);
  });

  it('should NOT flag 200 page with reCAPTCHA widget on a form', () => {
    const result = makeResult(200, '<html><body><form><input name="email"><script src="https://www.google.com/recaptcha/api.js"></script><div class="g-recaptcha"></div></form></body></html>');
    const detection = detectChallenge(result);
    expect(detection.isChallenge).toBe(false);
  });

  it('should NOT flag 200 page mentioning security providers in content', () => {
    const result = makeResult(200, '<html><body><h1>Security Report</h1><p>We evaluated datadome and perimeterx for our WAF solution. Cloudflare Ray ID appears in page footers.</p></body></html>');
    const detection = detectChallenge(result);
    expect(detection.isChallenge).toBe(false);
  });

  it('should STILL flag 200 page with definitive CF challenge tokens', () => {
    // A real CF challenge page served as 200 (small, with definitive markers)
    const result = makeResult(200, '<html><head><title>Just a moment...</title></head><body><div id="cf-browser-verification">cf_chl_opt challenge</div><script src="https://challenges.cloudflare.com/cdn-cgi/challenge"></script></body></html>');
    const detection = detectChallenge(result);
    expect(detection.isChallenge).toBe(true);
    expect(detection.confidence).toBeGreaterThanOrEqual(0.8);
  });

  it('should still flag 403 with incidental signatures (status code makes them relevant)', () => {
    const result = makeResult(403, '<html><body>Access denied. Please complete the captcha below. <div class="g-recaptcha"></div></body></html>');
    const detection = detectChallenge(result);
    expect(detection.isChallenge).toBe(true);
  });
});
