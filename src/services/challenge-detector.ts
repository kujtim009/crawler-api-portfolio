import { StrategyResult } from '../types';
import { isImpervaBlockPage } from './block-page';

export interface ChallengeDetection {
  isChallenge: boolean;
  type?: 'captcha' | 'js_challenge' | 'waf_block' | 'bot_detection' | 'access_denied';
  confidence: number;
  provider?: string;
  signals: string[];
}

interface Signature {
  pattern: RegExp;
  type: 'captcha' | 'js_challenge' | 'waf_block' | 'bot_detection' | 'access_denied';
  provider: string;
  signal: string;
  /** 'definitive' = only on real challenge pages; 'incidental' = may appear on legitimate pages */
  strength: 'definitive' | 'incidental';
}

const CHALLENGE_SIGNATURES: Signature[] = [
  // ── Definitive signatures: only appear on actual challenge/block pages ──

  // Cloudflare challenge tokens & interstitials
  { pattern: /cf-browser-verification|cf_chl_opt|cf-challenge/i, type: 'js_challenge', provider: 'Cloudflare', signal: 'cf-challenge token', strength: 'definitive' },
  { pattern: /Attention Required! \| Cloudflare/i, type: 'waf_block', provider: 'Cloudflare', signal: 'Cloudflare attention page', strength: 'definitive' },
  { pattern: /challenges\.cloudflare\.com/i, type: 'js_challenge', provider: 'Cloudflare', signal: 'Cloudflare challenge iframe', strength: 'definitive' },
  { pattern: /_cf_chl_tk/i, type: 'js_challenge', provider: 'Cloudflare', signal: 'cf challenge token param', strength: 'definitive' },

  // Cloudflare Turnstile
  { pattern: /challenges\.cloudflare\.com\/turnstile/i, type: 'captcha', provider: 'Cloudflare Turnstile', signal: 'Turnstile widget', strength: 'definitive' },

  // Akamai Bot Manager (specific tokens)
  { pattern: /_abck|ak_bmsc/i, type: 'bot_detection', provider: 'Akamai Bot Manager', signal: 'Akamai bot cookie/script', strength: 'definitive' },
  { pattern: /bmak\.js/i, type: 'bot_detection', provider: 'Akamai Bot Manager', signal: 'Akamai sensor data script', strength: 'definitive' },
  // Akamai Bot Manager behavioral challenge interstitial (served instead of the real page)
  { pattern: /sec-if-cpt-container|behavioral-content/i, type: 'bot_detection', provider: 'Akamai Bot Manager', signal: 'Akamai behavioral challenge page', strength: 'definitive' },
  { pattern: /scf-akamai-logo/i, type: 'bot_detection', provider: 'Akamai Bot Manager', signal: 'Akamai challenge branding', strength: 'definitive' },

  // PerimeterX / HUMAN Security
  { pattern: /px-captcha|_pxhd|_px3/i, type: 'bot_detection', provider: 'PerimeterX / HUMAN', signal: 'PX token or captcha', strength: 'definitive' },
  { pattern: /human\.com\/px/i, type: 'bot_detection', provider: 'PerimeterX / HUMAN', signal: 'HUMAN Security script', strength: 'definitive' },

  // DataDome (specific domain)
  { pattern: /datadome\.co/i, type: 'bot_detection', provider: 'DataDome', signal: 'DataDome script/resource', strength: 'definitive' },

  // Kasada
  { pattern: /kasada|_kpsdk/i, type: 'bot_detection', provider: 'Kasada', signal: 'Kasada SDK reference', strength: 'definitive' },

  // Imperva / Incapsula (specific tokens)
  { pattern: /_incap_ses|visid_incap|reese84/i, type: 'bot_detection', provider: 'Imperva/Incapsula', signal: 'Incapsula cookie/script', strength: 'definitive' },

  // AWS WAF
  { pattern: /awswaf|aws-waf-token/i, type: 'waf_block', provider: 'AWS WAF', signal: 'AWS WAF token', strength: 'definitive' },

  // Sucuri
  { pattern: /sucuri\.net/i, type: 'waf_block', provider: 'Sucuri', signal: 'Sucuri firewall', strength: 'definitive' },

  // Generic bot interstitials (specific phrasing only found on challenge pages)
  { pattern: /please verify you are (a human|not a robot)/i, type: 'bot_detection', provider: 'Unknown', signal: 'Human verification prompt', strength: 'definitive' },
  { pattern: /checking your browser/i, type: 'bot_detection', provider: 'Unknown', signal: 'Browser check interstitial', strength: 'definitive' },

  // ── Incidental signatures: commonly appear on legitimate pages ──

  // These are only meaningful when combined with a definitive signature
  // or on 403/503 responses. They match real pages with forms, CDN refs, etc.

  // Cloudflare Ray ID (appears in footers of all CF-proxied sites)
  { pattern: /cloudflare.*ray\s*ID/i, type: 'waf_block', provider: 'Cloudflare', signal: 'Cloudflare Ray ID block page', strength: 'incidental' },

  // reCAPTCHA (login forms, contact forms, signup)
  { pattern: /google\.com\/recaptcha|g-recaptcha/i, type: 'captcha', provider: 'Google reCAPTCHA', signal: 'reCAPTCHA widget', strength: 'incidental' },

  // hCaptcha (contact forms, login)
  { pattern: /hcaptcha\.com|h-captcha/i, type: 'captcha', provider: 'hCaptcha', signal: 'hCaptcha widget', strength: 'incidental' },

  // Generic "captcha" text (privacy policies, ToS, contact forms)
  { pattern: /captcha/i, type: 'captcha', provider: 'Unknown CAPTCHA', signal: 'Generic captcha reference', strength: 'incidental' },

  // Brand names that can appear in page content
  { pattern: /perimeterx/i, type: 'bot_detection', provider: 'PerimeterX / HUMAN', signal: 'PerimeterX reference', strength: 'incidental' },
  { pattern: /datadome/i, type: 'bot_detection', provider: 'DataDome', signal: 'DataDome reference', strength: 'incidental' },
  { pattern: /incapsula|imperva/i, type: 'bot_detection', provider: 'Imperva/Incapsula', signal: 'Imperva reference', strength: 'incidental' },
  { pattern: /akamai.*bot.*manager/i, type: 'bot_detection', provider: 'Akamai Bot Manager', signal: 'Akamai reference', strength: 'incidental' },
  { pattern: /shape.*security|f5.*bot/i, type: 'bot_detection', provider: 'Shape Security (F5)', signal: 'Shape/F5 reference', strength: 'incidental' },

  // Generic phrases that are too broad for 200s
  { pattern: /automated access|bot detected|unusual traffic/i, type: 'bot_detection', provider: 'Unknown', signal: 'Bot detection message', strength: 'incidental' },
  { pattern: /cloudproxy/i, type: 'waf_block', provider: 'Sucuri', signal: 'Cloudproxy reference', strength: 'incidental' },
  { pattern: /sensor_data/i, type: 'bot_detection', provider: 'Akamai Bot Manager', signal: 'Sensor data reference', strength: 'incidental' },
];

// Also detect from response headers
const HEADER_SIGNATURES: { header: string; pattern: RegExp; provider: string; signal: string }[] = [
  { header: 'server', pattern: /cloudflare/i, provider: 'Cloudflare', signal: 'Server: cloudflare header' },
  { header: 'x-sucuri-id', pattern: /.+/, provider: 'Sucuri', signal: 'X-Sucuri-ID header' },
  { header: 'x-datadome', pattern: /.+/, provider: 'DataDome', signal: 'X-DataDome header' },
  { header: 'x-px', pattern: /.+/, provider: 'PerimeterX / HUMAN', signal: 'X-PX header' },
  { header: 'x-akamai-session', pattern: /.+/, provider: 'Akamai', signal: 'X-Akamai-Session header' },
  { header: 'x-amzn-waf', pattern: /.+/, provider: 'AWS WAF', signal: 'X-AMZN-WAF header' },
  { header: 'cf-ray', pattern: /.+/, provider: 'Cloudflare', signal: 'CF-Ray header present' },
  { header: 'cf-cache-status', pattern: /.+/, provider: 'Cloudflare', signal: 'CF-Cache-Status header' },
];

export function detectChallenge(result: StrategyResult): ChallengeDetection {
  const signals: string[] = [];
  let detectedProvider: string | undefined;
  let detectedType: ChallengeDetection['type'];
  let highestConfidence = 0;

  // Check headers for anti-bot provider signals (always, even on 200)
  for (const sig of HEADER_SIGNATURES) {
    const headerVal = result.headers[sig.header];
    if (headerVal && sig.pattern.test(headerVal)) {
      signals.push(sig.signal);
      if (!detectedProvider) detectedProvider = sig.provider;
    }
  }

  if (result.challengeDetected === true) {
    signals.push('Strategy reported unresolved challenge');
    detectedType = detectedType || 'bot_detection';
    detectedProvider = detectedProvider || 'Unknown';
    highestConfidence = Math.max(highestConfidence, 0.9);
  }

  const body = result.body?.toString('utf-8', 0, Math.min(result.body?.length || 0, 100000)) || '';

  if (/html|^$/i.test(result.headers['content-type'] || '') && isImpervaBlockPage(body)) {
    return { isChallenge: true, type: 'waf_block', confidence: 0.95,
      provider: 'Imperva/Incapsula', signals: [...signals, 'Imperva denial iframe with incident ID'] };
  }

  // Check body signatures on blocked/challenged responses
  if (result.statusCode === 403 || result.statusCode === 503) {
    for (const sig of CHALLENGE_SIGNATURES) {
      if (sig.pattern.test(body)) {
        signals.push(sig.signal);
        if (!detectedType || sig.type === 'captcha') detectedType = sig.type;
        detectedProvider = sig.provider;
        highestConfidence = Math.max(highestConfidence, 0.9);
      }
    }

    // 403 with very small body or no HTML often indicates WAF block
    if (result.statusCode === 403 && (!result.body || result.body.length < 500) && highestConfidence === 0) {
      signals.push('Small 403 response body');
      detectedType = 'access_denied';
      highestConfidence = 0.6;
    }
  }

  // Check for challenge in 200 responses (some WAFs return 200 with challenge page)
  // Be VERY strict: legitimate pages commonly contain captcha widgets, CDN refs,
  // security brand names, etc. — these must NOT trigger false escalation.
  if (result.statusCode === 200 && result.body) {
    const matchedSigs: Signature[] = [];
    let definitiveCount = 0;
    let incidentalCount = 0;

    for (const sig of CHALLENGE_SIGNATURES) {
      if (sig.pattern.test(body)) {
        matchedSigs.push(sig);
        if (sig.strength === 'definitive') definitiveCount++;
        else incidentalCount++;
      }
    }

    const totalSigCount = definitiveCount + incidentalCount;
    const isSmallBody = body.length < 15000;
    const hasRedirect = /meta.*refresh/i.test(body) || /window\.location\s*=|document\.location\s*=/i.test(body);

    // For 200 responses, REQUIRE at least one definitive signature.
    // Incidental-only matches (reCAPTCHA on a login form, "captcha" in ToS,
    // "cloudflare" in a CDN URL) must NEVER trigger challenge escalation.
    if (definitiveCount > 0 && isSmallBody) {
      // Definitive signature on a small page — high confidence challenge
      for (const sig of matchedSigs) {
        signals.push(sig.signal);
        if (!detectedType) detectedType = sig.type;
        detectedProvider = sig.provider;
      }
      highestConfidence = Math.max(highestConfidence, 0.8);
    } else if (definitiveCount > 0 && hasRedirect && body.length < 50000) {
      // Definitive signature + redirect on a medium page
      for (const sig of matchedSigs) {
        signals.push(sig.signal);
        if (!detectedType) detectedType = sig.type;
        detectedProvider = sig.provider;
      }
      highestConfidence = Math.max(highestConfidence, 0.7);
    }
    // Incidental-only matches on 200 responses are NEVER flagged as challenges,
    // regardless of body size, count, or redirect presence.
  }

  const isChallenge = highestConfidence >= 0.6;

  return {
    isChallenge,
    type: isChallenge ? detectedType : undefined,
    confidence: highestConfidence,
    provider: detectedProvider,
    signals,
  };
}

export type DifficultyLevel = 'easy' | 'moderate' | 'hard' | 'very_hard';

export interface SiteAnalysis {
  challenge: ChallengeDetection;
  difficulty: DifficultyLevel;
  difficultyScore: number;
  factors: string[];
}

/** Optional retrieval context for more accurate difficulty scoring */
export interface RetrievalContext {
  strategy?: string;
  proxyType?: string;
  attempts?: number;
  rendered?: boolean;
}

export function analyzeSite(result: StrategyResult, retrieval?: RetrievalContext): SiteAnalysis {
  const challenge = detectChallenge(result);
  const factors: string[] = [];
  let score = 0;

  // Factor 1: Status code
  if (result.statusCode === 200) {
    // ok
  } else if (result.statusCode === 403 || result.statusCode === 503) {
    score += 30;
    factors.push(`Blocked with HTTP ${result.statusCode}`);
  } else if (result.statusCode === 429) {
    score += 20;
    factors.push('Rate limited (429)');
  }

  // Factor 2: Challenge detected
  if (challenge.isChallenge) {
    score += 25;
    factors.push(`Challenge detected: ${challenge.type}`);
  }

  // Factor 3: Known anti-bot provider
  if (challenge.provider && challenge.provider !== 'Unknown') {
    const hardProviders = ['Akamai Bot Manager', 'PerimeterX / HUMAN', 'Kasada', 'Shape Security (F5)'];
    const mediumProviders = ['Cloudflare', 'DataDome', 'Imperva/Incapsula'];

    if (hardProviders.includes(challenge.provider)) {
      score += 30;
      factors.push(`Enterprise anti-bot: ${challenge.provider}`);
    } else if (mediumProviders.includes(challenge.provider)) {
      score += 20;
      factors.push(`Anti-bot provider: ${challenge.provider}`);
    } else {
      score += 10;
      factors.push(`Protection: ${challenge.provider}`);
    }
  }

  // Factor 4: CAPTCHA
  if (challenge.type === 'captcha') {
    score += 20;
    factors.push('CAPTCHA required');
  }

  // Factor 5: Number of signals
  if (challenge.signals.length >= 3) {
    score += 10;
    factors.push(`Multiple protection signals (${challenge.signals.length})`);
  }

  // Factor 6: Body analysis for JS complexity
  const body = result.body?.toString('utf-8', 0, Math.min(result.body?.length || 0, 50000)) || '';
  const obfuscatedJs = (body.match(/eval\(|atob\(|\\x[0-9a-f]{2}|\\u[0-9a-f]{4}/gi) || []).length;
  if (obfuscatedJs > 3) {
    score += 10;
    factors.push('Obfuscated JavaScript detected');
  }

  // Factor 7: Retrieval difficulty — how hard was it to actually get a successful response?
  if (retrieval) {
    // Required residential proxy to succeed
    if (retrieval.proxyType === 'residential') {
      score += 25;
      factors.push('Required residential proxy');
    } else if (retrieval.proxyType === 'datacenter') {
      score += 5;
      factors.push('Required datacenter proxy');
    }

    if (retrieval.rendered) {
      score += 5;
      factors.push('Required browser rendering');
    }

    // Multiple attempts needed (soft-blocks / escalation happened)
    if (retrieval.attempts && retrieval.attempts >= 5) {
      score += 15;
      factors.push(`Required ${retrieval.attempts} attempts to succeed`);
    } else if (retrieval.attempts && retrieval.attempts >= 3) {
      score += 10;
      factors.push(`Required ${retrieval.attempts} attempts to succeed`);
    }
  }

  // Clamp score
  score = Math.min(score, 100);

  let difficulty: DifficultyLevel;
  if (score <= 10) difficulty = 'easy';
  else if (score <= 35) difficulty = 'moderate';
  else if (score <= 65) difficulty = 'hard';
  else difficulty = 'very_hard';

  if (factors.length === 0) {
    factors.push('No protection detected');
  }

  return {
    challenge,
    difficulty,
    difficultyScore: score,
    factors,
  };
}

export function looksLikeInteractiveChallenge(result: StrategyResult): boolean {
  const detection = detectChallenge(result);
  return detection.isChallenge && detection.confidence >= 0.6;
}
