import { CONFIG, type EgressPolicyConfig } from '../config.js';

// Opt-in egress policy for outbound provider fetches.
//
// DECISION: The default is 'any'. Ollama, LM Studio, llama.cpp and vLLM on localhost or the
// LAN are first-class supported providers, so refusing private address space by default would
// break the product's most common self-hosted deployment. Operators who only ever talk to
// public providers — or who expose /v1/passthrough to clients they do not fully trust — can
// opt into 'no-private' or 'allowlist'.
//
// This is a policy check, not a resolver. It rejects loopback, RFC 1918, CGNAT, link-local,
// multicast and ULA *literals* plus the cloud metadata names, which is what has to appear in
// an admin-configured base URL or redirect target for the host's own network to be reached.
// A hostname that resolves to a private address is not caught here; pair 'allowlist' with a
// resolving firewall if the target set must be closed against DNS rebinding.
const RESERVED_IPV4: ReadonlyArray<[string, number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, includes the EC2/GCE metadata address
  ['172.16.0.0', 12], // RFC 1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, includes 255.255.255.255
];

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'instance-data.ec2.internal',
]);

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function ipv4ToInt(host: string): number | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function maskFor(bits: number): number {
  return bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
}

function isReservedIPv4(host: string): boolean {
  const value = ipv4ToInt(host);
  if (value === null) return false;
  return RESERVED_IPV4.some(([base, bits]) => {
    const mask = maskFor(bits);
    return (value & mask) >>> 0 === (ipv4ToInt(base)! & mask) >>> 0;
  });
}

function isReservedIPv6(host: string): boolean {
  if (host === '::' || host === '::1') return true;
  // IPv4-mapped addresses must be judged by the IPv4 they carry, or ::ffff:127.0.0.1
  // would sidestep every IPv4 rule above.
  const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
  if (mappedDotted) return isReservedIPv4(mappedDotted[1]!);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mappedHex) {
    const high = Number.parseInt(mappedHex[1]!, 16);
    const low = Number.parseInt(mappedHex[2]!, 16);
    return isReservedIPv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  if (/^fe[89ab]/.test(host)) return true; // fe80::/10 link-local
  if (/^f[cd]/.test(host)) return true; // fc00::/7 unique local
  if (/^ff/.test(host)) return true; // multicast
  return false;
}

function isBlockedHost(host: string): boolean {
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (host.endsWith('.localhost')) return true;
  if (isReservedIPv4(host)) return true;
  return host.includes(':') && isReservedIPv6(host);
}

// Allowlist entries are `host`, `host:port`, or `*.suffix` (any subdomain of suffix, but not
// suffix itself). IPv6 literals are not supported in entries.
function matchesAllowlist(host: string, port: string, entry: string): boolean {
  const offset = entry.indexOf(':');
  const hostPart = normalizeHost(offset === -1 ? entry : entry.slice(0, offset));
  const portPart = offset === -1 ? '' : entry.slice(offset + 1);
  if (!hostPart) return false;
  if (portPart && portPart !== port) return false;
  if (hostPart.startsWith('*.')) {
    const suffix = hostPart.slice(1);
    return host.endsWith(suffix) && host !== suffix.slice(1);
  }
  return host === hostPart;
}

/**
 * Throws when `rawUrl` is not permitted by `policy`. Callers that let the error reach the
 * client get a message that names the host and the setting, never the full URL (which may
 * carry a provider key in its query string).
 */
export function enforceEgress(rawUrl: string | URL, policy: EgressPolicyConfig): void {
  const url = typeof rawUrl === 'string' ? new URL(rawUrl) : rawUrl;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`egress policy refuses the ${url.protocol} scheme`);
  }
  if (policy.policy === 'any') return;

  const host = normalizeHost(url.hostname);
  if (policy.policy === 'allowlist') {
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    if (!policy.allowlist.some((entry) => matchesAllowlist(host, port, entry.trim().toLowerCase()))) {
      throw new Error(`egress policy refuses '${host}': not in KEYGATE_EGRESS_ALLOWLIST`);
    }
    return;
  }
  if (isBlockedHost(host)) {
    throw new Error(`egress policy refuses '${host}': loopback, private, link-local or metadata address`);
  }
}

/** Applies the deployment's configured policy (KEYGATE_EGRESS_POLICY). */
export function assertEgressAllowed(rawUrl: string | URL): void {
  enforceEgress(rawUrl, CONFIG.egress);
}

const MAX_REDIRECTS = 5;

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function isReadMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD';
}

// Fetch redirect semantics: 303 turns any non-GET/HEAD method into a bodyless GET, and 301/302 do
// that only for POST. Other methods (PUT, PATCH, DELETE) keep their method on 301/302; 307/308
// preserve both method and body. Rewriting a configured PUT to GET would change the operation.
function redirectMethod(status: number, method: string): { method: string; dropBody: boolean } {
  if (isReadMethod(method)) return { method, dropBody: false };
  if (status === 303) return { method: 'GET', dropBody: true };
  if ((status === 301 || status === 302) && method === 'POST') {
    return { method: 'GET', dropBody: true };
  }
  return { method, dropBody: false };
}

const BODY_FRAMING_HEADERS = [
  'content-length',
  'content-type',
  'content-encoding',
  'content-language',
  'content-location',
  'transfer-encoding',
  'expect',
] as const;

// Headers that carry no provider credential and are safe to send to a different origin. The
// provider's auth header name is configurable (`auth.name`), so a denylist of well-known names is
// not enough: everything except this small allowlist is dropped on a cross-origin hop.
const CROSS_ORIGIN_SAFE_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'user-agent',
  'range',
]);

// The method changed to GET and the body is gone, so its framing and description headers must
// go too: a leftover content-length or content-type describes a body this request no longer
// has, and some servers reject the mismatch.
function stripBodyFramingHeaders(headers: Headers): void {
  for (const header of BODY_FRAMING_HEADERS) headers.delete(header);
}

// Provider keys are scoped to the provider origin; a cross-origin redirect is not a reason to
// hand them to an unrelated host (even one the policy permits). Custom headers are dropped too,
// because the configured auth header can be any name.
function stripHeadersForCrossOrigin(headers: Headers): void {
  for (const name of [...headers.keys()]) {
    if (!CROSS_ORIGIN_SAFE_HEADERS.has(name.toLowerCase())) headers.delete(name);
  }
}

async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function resolveRedirectTarget(location: string, current: URL, response: Response): Promise<URL> {
  try {
    return new URL(location, current);
  } catch {
    await discardBody(response);
    throw new Error(`egress policy refuses an invalid redirect target from '${current.hostname}'`);
  }
}

/**
 * Fetch that enforces the egress policy on every redirect hop. The built-in redirect follower is
 * always bypassed, for every policy: each `Location` is validated before any request is made to
 * it, so an upstream 3xx cannot reach loopback, private or metadata addresses. Under the default
 * `any` policy the target check is a no-op, but manual mode is still required so that provider
 * credentials and the request body are stripped on a cross-origin hop. Native following would
 * forward them, letting a permitted provider redirect the key to an unrelated host.
 */
export async function fetchWithEgress(
  rawUrl: string | URL,
  init: RequestInit = {},
  policy: EgressPolicyConfig = CONFIG.egress
): Promise<Response> {
  const initial = typeof rawUrl === 'string' ? rawUrl : rawUrl.toString();
  enforceEgress(initial, policy);

  let url = new URL(initial);
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  const headers = new Headers(init.headers);

  // One request per hop is deliberate: the next target cannot be validated until the previous
  // response's Location is known, so the calls must stay sequential.
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetch(url, {
      ...init,
      method,
      body,
      headers,
      // Manual mode exposes the 3xx and its Location header instead of silently contacting
      // the next hop, which is the whole point of validating the target first.
      redirect: 'manual',
    });

    if (!isRedirectStatus(response.status)) return response;

    const location = response.headers.get('location');
    if (!location) return response;

    if (redirects >= MAX_REDIRECTS) {
      await discardBody(response);
      throw new Error(`egress policy refuses more than ${MAX_REDIRECTS} redirects from '${url.hostname}'`);
    }

    const target = await resolveRedirectTarget(location, url, response);

    // Release the redirect's body before validating the target. If the Location is refused,
    // the throw below must not leave an unread body or its socket behind.
    await discardBody(response);

    // Validate before any request is made to the redirect target.
    enforceEgress(target, policy);

    const next = redirectMethod(response.status, method);
    if (next.dropBody) {
      body = undefined;
      stripBodyFramingHeaders(headers);
    }
    method = next.method;
    if (target.origin !== url.origin) {
      // A preserved body may contain the provider key (`auth.type: body`). It cannot be
      // sanitized here, so a cross-origin redirect that would forward it is refused instead.
      if (body != null) {
        throw new Error(
          `egress policy refuses a cross-origin redirect from '${url.hostname}' that would forward the request body`
        );
      }
      stripHeadersForCrossOrigin(headers);
    }

    url = target;
  }
}
