/**
 * DNS resolution cache with TTL.
 *
 * Reduces repeated DNS lookups for the same hostname (e.g. URL Guard checks).
 */

import * as dns from "node:dns/promises";

const dnsCache = new Map<string, { addresses: string[]; expiresAt: number }>();
const DNS_CACHE_TTL = 60_000; // 1 minute

/**
 * Cached DNS resolution. Returns both IPv4 and IPv6 addresses.
 * Results are cached for 60 seconds.
 */
export async function cachedResolve(hostname: string): Promise<string[]> {
  const cached = dnsCache.get(hostname);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.addresses;
  }

  const results = await Promise.allSettled([dns.resolve4(hostname), dns.resolve6(hostname)]);
  const addresses = results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
  if (addresses.length === 0) throw new Error(`DNS resolution failed: ${hostname}`);

  dnsCache.set(hostname, {
    addresses,
    expiresAt: Date.now() + DNS_CACHE_TTL,
  });
  return addresses;
}

/** Clear the DNS cache (for testing). */
export function clearDnsCache(): void {
  dnsCache.clear();
}
