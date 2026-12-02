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
