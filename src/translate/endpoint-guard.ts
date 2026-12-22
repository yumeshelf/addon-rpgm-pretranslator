import { isIPv4, isIPv6 } from 'node:net';
import { ProviderError } from './types.js';

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
]);

function expandIPv6Groups(rawHost: string): number[] | null {
  // Strip zone index if any (e.g. fe80::1%eth0)
  const host = rawHost.split('%')[0].toLowerCase();
  const halves = host.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (part === '') return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        // Dotted-quad IPv4 suffix
        if (i !== tokens.length - 1 || !isIPv4(tok)) return null;
        const octets = tok.split('.').map(Number);
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parsePart(halves[0]);
  if (left === null) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parsePart(halves[1]);
  if (right === null) return null;

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpLiteral(host: string): boolean {
  if (isIPv4(host)) {
    const octets = host.split('.').map(Number);
    // 169.254.0.0/16 (IPv4 link-local / cloud IMDS)
    if (octets[0] === 169 && octets[1] === 254) return true;
    // 0.0.0.0/8 (unspecified addresses)
    if (octets[0] === 0) return true;
    return false;
  }

  if (isIPv6(host)) {
    const groups = expandIPv6Groups(host);
    if (groups === null) return true;

    // ::/128 (unspecified)
    if (groups.every((g) => g === 0)) return true;

    // fe80::/10 (IPv6 link-local)
    if ((groups[0] & 0xffc0) === 0xfe80) return true;

    // fd00:ec2::254 (AWS IPv6 IMDS)
    if (
      groups[0] === 0xfd00 &&
      groups[1] === 0x0ec2 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 0x0254
    ) {
      return true;
    }

    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Validates and canonicalizes an outbound provider endpoint URL against SSRF
 * rules, stripping trailing slashes and omitting raw query/fragment text from errors.
 */
export function validateEndpointUrl(
  rawUrl: string,
  options: { readonly allowLoopbackHttp: boolean }
): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ProviderError('Invalid provider endpoint URL', 'SSRF_BLOCKED', false);
  }

  const safeLocation = `${url.origin}${url.pathname}`;

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ProviderError(
      `Unsupported provider endpoint scheme: ${url.protocol}`,
      'SSRF_BLOCKED',
      false
    );
  }

  if (url.username.length > 0 || url.password.length > 0) {
    throw new ProviderError(
      'Provider endpoint URL must not contain embedded credentials',
      'SSRF_BLOCKED',
      false
    );
  }

  if (url.search.length > 0 || url.hash.length > 0) {
    throw new ProviderError(
      `Provider endpoint URL must not contain query strings or fragments: ${safeLocation}`,
      'SSRF_BLOCKED',
      false
    );
  }

  const strippedHost =
    url.hostname.startsWith('[') && url.hostname.endsWith(']')
      ? url.hostname.slice(1, -1).toLowerCase()
      : url.hostname.toLowerCase();

  if (isBlockedIpLiteral(strippedHost)) {
    throw new ProviderError(
      `Blocked provider endpoint address: ${safeLocation}`,
      'SSRF_BLOCKED',
      false
    );
  }

  if (url.protocol === 'http:') {
    const isLoopback = LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase());
    if (!options.allowLoopbackHttp || !isLoopback) {
      throw new ProviderError(
        `Plaintext HTTP is not allowed for provider endpoint: ${safeLocation}`,
        'SSRF_BLOCKED',
        false
      );
    }
  }

  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * Single-source provider base URL validator and canonicalizer.
 * Allows loopback HTTP only for `openai` and `ollama`; enforces HTTPS-only for `deepl`.
 */
export function validateProviderBaseUrl(
  provider: 'openai' | 'ollama' | 'deepl',
  rawUrl: string
): string {
  return validateEndpointUrl(rawUrl, {
    allowLoopbackHttp: provider === 'openai' || provider === 'ollama',
  });
}

/**
 * Returns true iff `normalizedUrl` uses `http:` or `https:` and targets a loopback host.
 */
export function isLoopbackEndpoint(normalizedUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(normalizedUrl);
  } catch {
    return false;
  }
  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())
  );
}
