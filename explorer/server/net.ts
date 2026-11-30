// SPDX-License-Identifier: Apache-2.0

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK.has(host.trim().toLowerCase());
}

export function hostnameOf(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? trimmed : trimmed.slice(1, end);
  }
  return trimmed.replace(/:\d+$/, "");
}

/**
 * Whether a socket peer address is on this machine: 127.0.0.0/8 or ::1, also written as an IPv4-mapped IPv6 address
 * (`::ffff:127.0.0.1`). This reads the address Node reports for the connection, not a Host header.
 */
export function isLoopbackAddress(address: string): boolean {
  let text = address.trim().toLowerCase();
  if (text.startsWith("::ffff:")) text = text.slice("::ffff:".length);
  if (text === "::1" || text === "0:0:0:0:0:0:0:1") return true;
  const parts = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  return parts !== null && parts.slice(1).every((part) => Number(part) <= 255);
}

/** Headers that a proxy adds when it forwards a request. */
const FORWARDING_HEADERS = ["x-forwarded-for", "x-forwarded-host", "forwarded", "x-real-ip"] as const;

/**
 * Whether a request skips the rate limit: it comes straight from this machine, such as a local exporter
 * or a script. Both must hold:
 * - the socket peer is loopback. A client cannot set that address.
 * - no forwarding header is present. A request that a proxy forwarded is never exempt, even from a proxy on this
 *   machine and even with TRUST_PROXY=1, so a header can only take the exemption away, never grant it.
 * `limitLoopback` (RATE_LIMIT_LOOPBACK=1) turns the exemption off, for a proxy or tunnel that adds no such header.
 */
export function rateExempt(remoteAddress: string | undefined, headers: Readonly<Record<string, string | string[] | undefined>>, limitLoopback: boolean): boolean {
  if (limitLoopback || !remoteAddress || !isLoopbackAddress(remoteAddress)) return false;
  return FORWARDING_HEADERS.every((name) => headers[name] === undefined);
}

/** Bind address does not grant Host trust. Only loopback and TRUSTED_HOSTS match. */
export function hostAllowed(hostHeader: string, trustedHosts: readonly string[]): boolean {
  const host = hostnameOf(hostHeader);
  if (isLoopbackHost(host)) return true;
  return trustedHosts.includes(host);
}

/**
 * The client address a trusted proxy reports in `X-Forwarded-For`. A proxy appends the address it saw,
 * so the last element is the one it vouches for. Earlier elements come from the client and can be forged.
 */
export function forwardedClient(header: string | string[] | undefined): string | null {
  const text = Array.isArray(header) ? header.join(",") : header;
  if (typeof text !== "string") return null;
  const last = text.split(",").pop()?.trim();
  return last ? last : null;
}

export function assertHttpUrl(url: string, label: string, loopbackOnly: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (parsed.username || parsed.password) throw new Error(`${label} must not contain credentials`);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`${label} must be http or https`);
  if (loopbackOnly && !isLoopbackHost(parsed.hostname.replace(/^\[|\]$/g, ""))) {
    throw new Error(`${label} must stay on loopback`);
  }
}
