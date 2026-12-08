import { StrategyResult } from '../types';
import { logger } from '../utils/logger';
import { isImpervaBlockPage } from './block-page';

export interface NormalizedResult {
  html: string;
  htmlBase64: string;
  charset: string;
  contentType: string;
  byteLength: number;
}

export function normalizeResult(result: StrategyResult): NormalizedResult {
  const contentType = result.headers['content-type'] || 'text/html';
  const charset = extractCharset(contentType) || 'utf-8';

  let html: string;
  if (result.body) {
    try {
      // Decode buffer based on detected charset
      html = decodeBuffer(result.body, charset);
    } catch {
      logger.warn('Failed to decode with charset, falling back to utf-8', { charset });
      html = result.body.toString('utf-8');
    }
  } else {
    html = '';
  }

  const htmlBase64 = Buffer.from(html, 'utf-8').toString('base64');

  return {
    html,
    htmlBase64,
    charset,
    contentType,
    byteLength: result.body?.length || 0,
  };
}

function extractCharset(contentType: string): string | null {
  const match = contentType.match(/charset=([^\s;]+)/i);
  if (match) {
    return match[1].replace(/['"]/g, '').toLowerCase();
  }
  return null;
}

function decodeBuffer(buffer: Buffer, charset: string): string {
  const normalized = charset.toLowerCase().replace(/[^a-z0-9]/g, '');

  // Map common charset names to Node.js supported encodings
  const charsetMap: Record<string, BufferEncoding> = {
    'utf8': 'utf-8',
    'utf16le': 'utf16le',
    'latin1': 'latin1',
    'iso88591': 'latin1',
    'ascii': 'ascii',
    'binary': 'binary',
    'base64': 'base64',
    'hex': 'hex',
  };

  const encoding = charsetMap[normalized] || 'utf-8';
  return buffer.toString(encoding);
}

/**
 * Detect CDN/WAF soft-block pages that return HTTP 200 but contain
 * access denied or similar error content instead of real page data.
 * These are small pages (<10KB) with telltale denial phrases.
 */
export function isSoftBlocked(html: string): string | null {
  if (isImpervaBlockPage(html)) return 'Imperva denial iframe';
  if (html.length > 10000) return null; // Real pages are larger
  const lower = html.toLowerCase();
  if (/access denied/i.test(html) && /you don.t have permission/i.test(html)) return 'CDN access denied';
  if (/access denied/i.test(html) && /errors\.edgesuite\.net/i.test(html)) return 'Akamai access denied';
  if (/<title>\s*access denied\s*<\/title>/i.test(html)) return 'Access denied page';
  if (/<title>\s*403 forbidden\s*<\/title>/i.test(html)) return '403 forbidden page';
  if (/<title>\s*blocked\s*<\/title>/i.test(html)) return 'Blocked page';
  if (/automated access/i.test(html) && /blocked/i.test(html)) return 'Bot block page';
  if (/request blocked/i.test(html) && lower.includes('security')) return 'Security block page';
  if (/pardon our interruption/i.test(html)) return 'Akamai bot manager';
  if (/sec-if-cpt-container|behavioral-content/i.test(html) && /akamai/i.test(html)) return 'Akamai behavioral challenge';
  if (/scf-akamai-logo/i.test(html)) return 'Akamai challenge page';
  return null;
}

export function isSuccessfulHtml(result: StrategyResult, method = 'GET'): boolean {
  if (!result.success || (result.actionResults?.failed || 0) > 0) return false;
  if (result.challengeDetected) return false;
  if (result.statusCode < 200 || result.statusCode >= 300) return false;
  if (method === 'HEAD' || result.statusCode === 204) return true;
  if (!result.body || result.body.length === 0) return false;

  const contentType = (result.headers['content-type'] || '').toLowerCase();
  // Accept HTML (text/html, application/xhtml+xml), XML-family payloads
  // (sitemaps, RSS, Atom feeds — application/xml, text/xml, application/rss+xml,
  // application/atom+xml), JSON, JavaScript, text, or a missing content-type. Reject explicit
  // binary content types.
  const isHtmlLike = contentType.includes('html') || contentType.includes('xhtml');
  const isXmlLike = contentType.includes('xml') || contentType.includes('rss') || contentType.includes('atom');
  const mediaType = contentType.split(';', 1)[0].trim();
  const isJavaScript = ['application/javascript', 'application/ecmascript', 'application/x-javascript'].includes(mediaType);
  const isData = contentType.includes('json') || contentType.startsWith('text/') || isJavaScript;
  if (contentType && !isHtmlLike && !isXmlLike && !isData) {
    return false;
  }

  // Detect soft-block pages (HTTP 200 but actually access denied). Soft-block
  // detection is HTML-specific; XML/RSS/Atom payloads (e.g. sitemaps) are never
  // soft-block pages, so skip the check for XML-family content to avoid false
  // negatives that would wrongly escalate the waterfall.
  if (isHtmlLike || !contentType) {
    const html = result.body.toString('utf-8');
    const softBlock = isSoftBlocked(html);
    if (softBlock) {
      logger.warn('Soft-block detected in 200 response', { reason: softBlock, htmlLength: html.length });
      return false;
    }
  }

  return true;
}

/** Recognize empty application shells without penalizing small static pages or SSR. */
export function needsJavaScriptRendering(result: StrategyResult): boolean {
  const type = result.headers['content-type'] || '';
  if (type && !/html/i.test(type)) return false;
  const html = result.body?.toString('utf8') || '';
  if (!/<script\b/i.test(html)) return false;
  const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] || html;
  const text = body.replace(/<(script|style|noscript|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]*>/g, ' ').replace(/&(?:nbsp|#160);/gi, ' ').trim();
  const emptyRoot = /<(?:div|main|app-root)\b[^>]*(?:id=["'](?:root|app|__next|__nuxt)["']|app-root)[^>]*>\s*<\//i.test(body)
    || /<app-root\b[^>]*>\s*<\/app-root>/i.test(body);
  return text.length === 0 || (emptyRoot && text.length < 80)
    || (text.length < 150 && /(?:enable|turn on) javascript/i.test(text));
}
