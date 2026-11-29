/**
 * URL-safety helpers for server-side fetches and client URL sanitization.
 *
 * Kept isomorphic (no Node built-ins) so client components and edge/route
 * code can import `safeHttpUrl` / `isPrivateHostname` cleanly. Server-side
 * DNS-validated fetching lives in `@/lib/safe-fetch`.
 */

const BLOCKED_HOSTNAMES = new Set(["localhost", "metadata.google.internal", "metadata"]);

function parseIpv6Hextets(addr: string): number[] | null {
  let clean = addr.toLowerCase().replace(/^\[|\]$/g, "");
  // Strip IPv6 zone index if present (e.g. fe80::1%eth0)
  const zoneIdx = clean.indexOf("%");
  if (zoneIdx !== -1) clean = clean.slice(0, zoneIdx);
  if (!clean.includes(":")) return null;

  // Convert trailing dotted IPv4 (e.g. ::ffff:127.0.0.1) to two 16-bit groups.
  const lastColon = clean.lastIndexOf(":");
  const tail = clean.slice(lastColon + 1);
  if (tail.includes(".")) {
    const m = tail.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octets.some((o) => o > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    clean = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const parts = clean.split("::");
  if (parts.length > 2) return null;

  const left = parts[0] ? parts[0].split(":").filter(Boolean) : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (parts.length === 1 && left.length !== 8) return null;
  if (parts.length === 2 && missing < 0) return null;

  const fullStrings = [
    ...left,
    ...Array.from({ length: Math.max(0, missing) }, () => "0"),
    ...right,
  ];
  if (fullStrings.length !== 8) return null;

  const out: number[] = [];
  for (const s of fullStrings) {
    if (!/^[0-9a-f]{1,4}$/.test(s)) return null;
    out.push(parseInt(s, 16));
  }
  return out;
}

function isPrivateIpv4Tuple(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true; // this-network, RFC1918, loopback
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast + reserved
  return false;
}

/** True for loopback, link-local, private, CGNAT, NAT64, 6to4, multicast and reserved hosts. */
export function isPrivateHostname(hostname: string): boolean {
  const h = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (!h) return true;
  if (BLOCKED_HOSTNAMES.has(h)) return true;
  if (
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.endsWith(".localdomain") ||
    h.endsWith(".arpa")
  ) {
    return true;
  }

  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    return isPrivateIpv4Tuple(Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4]));
  }

  const v6 = parseIpv6Hextets(h);
  if (v6) {
    const allZeroExceptLast = v6.slice(0, 7).every((x) => x === 0);
    if (allZeroExceptLast && (v6[7] === 0 || v6[7] === 1)) return true; // :: and ::1
    if ((v6[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((v6[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((v6[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
    if ((v6[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast

    // ::ffff:0:0/96 IPv4-mapped
    if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff) {
      return isPrivateIpv4Tuple(v6[6] >> 8, v6[6] & 0xff, v6[7] >> 8, v6[7] & 0xff);
    }

    // 64:ff9b::/96 NAT64
    if (v6[0] === 0x0064 && v6[1] === 0xff9b && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0) {
      return isPrivateIpv4Tuple(v6[6] >> 8, v6[6] & 0xff, v6[7] >> 8, v6[7] & 0xff);
    }

    // 2002::/16 6to4 (embedded IPv4 in hextets 1 and 2)
    if (v6[0] === 0x2002) {
      return isPrivateIpv4Tuple(v6[1] >> 8, v6[1] & 0xff, v6[2] >> 8, v6[2] & 0xff);
    }
  } else if (h.includes(":")) {
    // Unparseable IPv6 literal — fail closed.
    return true;
  }

  return false;
}

/** http(s) only, and the host must be publicly routable. */
export function isSafePublicUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    if (!u.hostname) return false;
    return !isPrivateHostname(u.hostname);
  } catch {
    return false;
  }
}

/**
 * AI provider endpoints allow http(s) on localhost/RFC1918 in local dev (for
 * self-hosted Ollama / LM Studio on the home LAN) and tighten to strictly
 * public endpoints in production.
 */
export function isAllowedAiBaseUrl(raw: string): boolean {
  if (process.env.NODE_ENV !== "production") {
    try {
      const u = new URL(raw);
      return u.protocol === "http:" || u.protocol === "https:";
    } catch {
      return false;
    }
  }
  return isSafePublicUrl(raw);
}

/**
 * Sanitize URLs stored in the database before passing to <a href> or <img src>.
 * Rejects javascript:, data:, vbscript:, file:, protocol-relative //, etc.
 */
export function safeHttpUrl(
  raw: string | null | undefined,
  opts: { allowRelative?: boolean } = {},
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (opts.allowRelative && trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed;
  }
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * Web-push endpoints must belong to a known push service. Without this, any
 * authenticated member could turn the server into a POST primitive against an
 * arbitrary HTTPS host (payload is encrypted, but it is still SSRF-adjacent).
 */
const PUSH_HOSTS = new Set([
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
  "push.services.mozilla.com",
]);
const PUSH_HOST_SUFFIXES = [".push.apple.com", ".notify.windows.com"];

export function isAllowedPushEndpoint(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return PUSH_HOSTS.has(h) || PUSH_HOST_SUFFIXES.some((suffix) => h.endsWith(suffix));
  } catch {
    return false;
  }
}
