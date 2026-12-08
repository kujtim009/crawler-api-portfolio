import { URL } from 'url';
import * as dns from 'dns';
import * as net from 'net';
import { config } from '../config';
import { logger } from '../utils/logger';

interface CidrRange {
  address: number[];
  prefixLen: number;
  isV6: boolean;
}

function parseIpToNumbers(ip: string): { nums: number[]; isV6: boolean } | null {
  if (net.isIPv4(ip)) {
    return { nums: ip.split('.').map(Number), isV6: false };
  }
  if (net.isIPv6(ip)) {
    // Expand IPv6 to full 8 groups
    const expanded = expandIPv6(ip);
    const groups = expanded.split(':').map(g => parseInt(g, 16));
    return { nums: groups, isV6: true };
  }
  return null;
}

function expandIPv6(ip: string): string {
  // Handle IPv4-mapped IPv6
  if (ip.includes('.')) {
    const parts = ip.split(':');
    const v4 = parts.pop()!;
    const v4Parts = v4.split('.').map(Number);
    const hex1 = ((v4Parts[0] << 8) | v4Parts[1]).toString(16);
    const hex2 = ((v4Parts[2] << 8) | v4Parts[3]).toString(16);
    ip = parts.join(':') + ':' + hex1 + ':' + hex2;
  }

  const halves = ip.split('::');
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    const middle = Array(missing).fill('0000');
    const full = [...left, ...middle, ...right];
    return full.map(g => g.padStart(4, '0')).join(':');
  }
  return ip.split(':').map(g => g.padStart(4, '0')).join(':');
}

function parseCidr(cidr: string): CidrRange | null {
  const [addr, prefix] = cidr.split('/');
  const prefixLen = parseInt(prefix, 10);
  const parsed = parseIpToNumbers(addr);
  if (!parsed) return null;
  return { address: parsed.nums, prefixLen, isV6: parsed.isV6 };
}

function ipInCidr(ip: { nums: number[]; isV6: boolean }, cidr: CidrRange): boolean {
  if (ip.isV6 !== cidr.isV6) return false;

  const bitsPerGroup = ip.isV6 ? 16 : 8;
  let remainingBits = cidr.prefixLen;

  for (let i = 0; i < ip.nums.length && remainingBits > 0; i++) {
    const bitsToCheck = Math.min(remainingBits, bitsPerGroup);
    const mask = ((1 << bitsToCheck) - 1) << (bitsPerGroup - bitsToCheck);
    if ((ip.nums[i] & mask) !== (cidr.address[i] & mask)) {
      return false;
    }
    remainingBits -= bitsToCheck;
  }
  return true;
}

const parsedBlockedRanges: CidrRange[] = (config.blockedIpCidrs as string[])
  .map(parseCidr)
  .filter((r): r is CidrRange => r !== null);

function isBlockedIp(ip: string): boolean {
  const parsed = parseIpToNumbers(ip);
  if (!parsed) return true; // Block unparseable IPs
  return parsedBlockedRanges.some(range => ipInCidr(parsed, range));
}

export interface ValidatedUrl {
  original: string;
  parsed: URL;
  hostname: string;
  resolvedIps: string[];
  /** The first resolved IP -- use this to pin connections and prevent DNS rebinding */
  pinnedIp: string;
}

export async function validateUrl(urlString: string): Promise<ValidatedUrl> {
  // Parse URL
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new UrlValidationError('INVALID_URL', `Cannot parse URL: ${urlString}`);
  }

  // Scheme check
  if (!(config.allowedSchemes as readonly string[]).includes(parsed.protocol.replace(':', ''))) {
    throw new UrlValidationError(
      'INVALID_URL',
      `Scheme "${parsed.protocol}" not allowed. Only ${config.allowedSchemes.join(', ')} permitted.`
    );
  }

  // No credentials in URL
  if (parsed.username || parsed.password) {
    throw new UrlValidationError('INVALID_URL', 'URLs with credentials are not allowed.');
  }

  // Hostname must exist
  if (!parsed.hostname) {
    throw new UrlValidationError('INVALID_URL', 'URL must have a hostname.');
  }

  // Check if hostname is a raw IP
  if (net.isIP(parsed.hostname)) {
    if (isBlockedIp(parsed.hostname)) {
      throw new UrlValidationError('SSRF_BLOCKED', `Direct IP access to ${parsed.hostname} is blocked.`);
    }
    return {
      original: urlString,
      parsed,
      hostname: parsed.hostname,
      resolvedIps: [parsed.hostname],
      pinnedIp: parsed.hostname,
    };
  }

  // DNS resolution to prevent SSRF via DNS rebinding.
  // The resolved IP is pinned and passed through to fetch strategies so
  // they connect to this exact IP, preventing TOCTOU rebinding attacks.
  const resolvedIps = await resolveDns(parsed.hostname);
  for (const ip of resolvedIps) {
    if (isBlockedIp(ip)) {
      throw new UrlValidationError(
        'SSRF_BLOCKED',
        `Hostname "${parsed.hostname}" resolves to blocked IP ${ip}.`
      );
    }
  }

  return {
    original: urlString,
    parsed,
    hostname: parsed.hostname,
    resolvedIps,
    pinnedIp: resolvedIps[0],
  };
}

async function resolveDns(hostname: string): Promise<string[]> {
  // Preserve both family outcomes; a resolver failure is not a malformed URL.
  const lookup = (family: 4 | 6): Promise<{ addresses: string[]; code: string }> =>
    new Promise(resolve => {
      const callback = (error: NodeJS.ErrnoException | null, addresses: string[]) => {
        const code = error ? (/^[A-Z0-9_]+$/.test(error.code || '') ? error.code! : 'DNS_ERROR') : 'ENODATA';
        resolve({ addresses: error ? [] : addresses || [], code });
      };
      if (family === 4) dns.resolve4(hostname, callback);
      else dns.resolve6(hostname, callback);
    });
  const ipv4 = await lookup(4);
  if (ipv4.addresses.length) return ipv4.addresses;
  const ipv6 = await lookup(6);
  if (ipv6.addresses.length) return ipv6.addresses;
  // Long-running c-ares resolvers can retain unusable DNS configuration after
  // network changes. Consult the OS resolver once, without changing system DNS.
  // The caller validates every returned address before pinning a connection.
  const system = await new Promise<{ addresses: string[]; code: string }>(resolve => {
    const timer = setTimeout(() => resolve({ addresses: [], code: 'ETIMEOUT' }), 3000);
    dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      clearTimeout(timer);
      const code = error ? (/^[A-Z0-9_]+$/.test(error.code || '') ? error.code! : 'DNS_ERROR') : 'ENODATA';
      resolve({ addresses: error ? [] : [...new Set((addresses || []).map(a => a.address))], code });
    });
  });
  if (system.addresses.length) return system.addresses;
  throw new UrlValidationError('DNS_RESOLUTION_FAILED',
    `DNS resolution failed for ${hostname} (IPv4/A: ${ipv4.code}; IPv6/AAAA: ${ipv6.code}; system resolver: ${system.code}). `
    + 'No usable address was returned; retrieval did not start. Direct DNS and the system resolver returned no usable address. Check local network/DNS availability; this is not a browser or proxy rejection.');
}

export class UrlValidationError extends Error {
  constructor(
    public readonly code: 'INVALID_URL' | 'SSRF_BLOCKED' | 'DNS_RESOLUTION_FAILED',
    message: string
  ) {
    super(message);
    this.name = 'UrlValidationError';
  }
}

export function validateRedirectUrl(redirectUrl: string, originalHostname: string, redirectDepth: number, maxRedirects: number): void {
  if (redirectDepth > maxRedirects) {
    throw new UrlValidationError('INVALID_URL', `Max redirects (${maxRedirects}) exceeded.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(redirectUrl);
  } catch {
    throw new UrlValidationError('INVALID_URL', `Invalid redirect URL: ${redirectUrl}`);
  }

  if (!(config.allowedSchemes as readonly string[]).includes(parsed.protocol.replace(':', ''))) {
    throw new UrlValidationError('SSRF_BLOCKED', `Redirect to disallowed scheme: ${parsed.protocol}`);
  }

  // Check for IP-based redirects to private ranges
  if (net.isIP(parsed.hostname) && isBlockedIp(parsed.hostname)) {
    throw new UrlValidationError('SSRF_BLOCKED', `Redirect targets blocked IP: ${parsed.hostname}`);
  }
}
