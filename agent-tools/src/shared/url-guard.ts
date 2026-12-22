/**
 * SSRF guard — shared by server, fetch fallback, and Desktop Browser Bridge.
 * Agent fetch (`assertSafeUrl`) is http/https only and blocks private IPs.
 *
 * User-driven Desktop navigation (内置浏览器 / Bridge navigate) uses
 * `assertNavigableUrl`, which allows LAN/localhost and local `file://`
 * (no UNC hosts). Cloud metadata remains blocked.
 */

import { cachedResolve } from "./dns-cache.js";
import net from "node:net";

export class UrlGuardError extends Error {
  readonly code = "ssrf_blocked" as const;

  constructor(message: string) {
    super(message);
    this.name = "UrlGuardError";
  }
}

export class DnsResolveError extends UrlGuardError {
  constructor(hostname: string) {
    super(`DNS resolution failed: ${hostname}`);
    this.name = "DnsResolveError";
  }
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
]);

/** Cloud metadata / link-local — never allowed, even for user navigation. */
const BLOCKED_NAVIGATE_HOSTNAMES = new Set([
  "metadata.google.internal",
]);

const MAX_REDIRECTS = 5;

export interface ParseUrlOptions {
  /** When true, allow private/LAN/localhost (user-initiated browser only). */
  allowPrivate?: boolean;
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  return privateAddresses.check(ip, "ipv6");
}

const privateAddresses = new net.BlockList();
for (const [network, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const) {
  privateAddresses.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10]] as const) {
  privateAddresses.addSubnet(network, prefix, "ipv6");
}
const metadataAddresses = new net.BlockList();
metadataAddresses.addSubnet("169.254.0.0", 16, "ipv4");

function ipHostname(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function isPrivateIp(ip: string): boolean {
  const kind = net.isIP(ip);
  if (kind === 4) return isPrivateIpv4(ip);
  if (kind === 6) return isPrivateIpv6(ip);
  return true;
}

function isCloudMetadataIpv4(ip: string): boolean {
  if (net.isIP(ip) === 6) return metadataAddresses.check(ip, "ipv6");
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  // AWS/GCP/Azure link-local metadata endpoint
  return a === 169 && b === 254;
}

function assertHostnameAllowed(hostname: string, allowPrivate: boolean): void {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (BLOCKED_NAVIGATE_HOSTNAMES.has(h)) {
    throw new UrlGuardError(`blocked hostname: ${hostname}`);
  }
  if (allowPrivate) return;
  if (BLOCKED_HOSTNAMES.has(h)) {
    throw new UrlGuardError(`blocked hostname: ${hostname}`);
  }
  if (h.endsWith(".localhost")) {
    throw new UrlGuardError(`blocked hostname: ${hostname}`);
  }
}

/** Parse and validate URL scheme + hostname rules (no DNS yet). */
export function parseAllowedUrl(urlString: string, opts: ParseUrlOptions = {}): URL {
  const allowPrivate = opts.allowPrivate === true;
  let parsed: URL;
  try {
    parsed = new URL(urlString.trim());
  } catch {
    throw new UrlGuardError("invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UrlGuardError(`unsupported scheme: ${parsed.protocol}`);
  }
  if (!parsed.hostname) {
    throw new UrlGuardError("missing hostname");
  }
  assertHostnameAllowed(parsed.hostname, allowPrivate);
  const hostname = ipHostname(parsed.hostname);
  if (net.isIP(hostname)) {
    if (isCloudMetadataIpv4(hostname)) {
      throw new UrlGuardError(`blocked IP: ${parsed.hostname}`);
    }
    if (!allowPrivate && isPrivateIp(hostname)) {
      throw new UrlGuardError(`blocked IP: ${parsed.hostname}`);
    }
  }
  return parsed;
}

async function resolveAndAssert(hostname: string, allowPrivate: boolean): Promise<void> {
  assertHostnameAllowed(hostname, allowPrivate);
  hostname = ipHostname(hostname);
  if (net.isIP(hostname)) {
    if (isCloudMetadataIpv4(hostname)) {
      throw new UrlGuardError(`blocked IP: ${hostname}`);
    }
    if (!allowPrivate && isPrivateIp(hostname)) {
      throw new UrlGuardError(`blocked IP: ${hostname}`);
    }
    return;
  }
  let addresses: string[];
  try {
    addresses = await cachedResolve(hostname);
  } catch {
    throw new DnsResolveError(hostname);
  }
  if (addresses.length === 0) {
    throw new DnsResolveError(hostname);
  }
  for (const addr of addresses) {
    if (isCloudMetadataIpv4(addr) || (!allowPrivate && isPrivateIp(addr))) {
      throw new UrlGuardError(`hostname ${hostname} resolves to blocked IP ${addr}`);
    }
  }
}

/** Full SSRF validation including DNS (agent fetch / Browser Bridge). */
export async function assertSafeUrl(urlString: string): Promise<URL> {
  const parsed = parseAllowedUrl(urlString);
  await resolveAndAssert(parsed.hostname, false);
  return parsed;
}

/**
 * Parse a local file:// URL for Desktop navigation.
 * Allows empty host / localhost only (disk paths). Blocks UNC `file://server/...`.
 */
export function parseNavigableFileUrl(urlString: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(urlString.trim());
  } catch {
    throw new UrlGuardError("invalid URL");
  }
  if (parsed.protocol !== "file:") {
    throw new UrlGuardError(`unsupported scheme: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  // file:///E:/path → hostname ""; file://localhost/E:/path → localhost
  // file://server/share → UNC — reject (remote filesystem via file protocol)
  if (host && host !== "localhost") {
    throw new UrlGuardError("remote file:// (UNC) not allowed");
  }
  // pathname must exist (Windows drive paths appear as /E:/... on Chromium)
  if (!parsed.pathname || parsed.pathname === "/") {
    throw new UrlGuardError("invalid file URL path");
  }
  return parsed;
}

/**
 * User-initiated navigation (Desktop 内置浏览器 / Bridge navigate).
 * Allows LAN/localhost and local file://; blocks cloud metadata and UNC file hosts.
 * Agent silent fetch still uses assertSafeUrl (no file://).
 */
export async function assertNavigableUrl(urlString: string): Promise<URL> {
  const trimmed = urlString.trim();
  let protocol = "";
  try {
    protocol = new URL(trimmed).protocol;
  } catch {
    throw new UrlGuardError("invalid URL");
  }
  if (protocol === "file:") {
    return parseNavigableFileUrl(trimmed);
  }
  const parsed = parseAllowedUrl(trimmed, { allowPrivate: true });
  await resolveAndAssert(parsed.hostname, true);
  return parsed;
}

export interface SafeFetchOptions {
  maxRedirects?: number;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Override URL validation (tests may skip DNS). Default: assertSafeUrl */
  validateUrl?: (url: string) => Promise<URL>;
}

/**
 * Fetch with SSRF validation on each redirect hop.
 */
export async function fetchWithSafeUrl(
  urlString: string,
  init: RequestInit = {},
  opts: SafeFetchOptions = {},
): Promise<Response> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS;
  const validate = opts.validateUrl ?? assertSafeUrl;
  let current = await validate(urlString);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const controller = new AbortController();
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(current.href, {
        ...init,
        signal: controller.signal,
        redirect: "manual",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (compatible; ZeroBot/1.0; +https://github.com/zero-ai)",
          ...opts.headers,
          ...(init.headers as Record<string, string> | undefined),
        },
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) return res;
        if (hop >= maxRedirects) {
          throw new UrlGuardError("too many redirects");
        }
        current = await validate(new URL(loc, current.href).href);
        continue;
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new UrlGuardError("redirect loop");
}
