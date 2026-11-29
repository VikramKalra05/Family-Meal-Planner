import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isAllowedAiBaseUrl, isPrivateHostname, isSafePublicUrl } from "./security";

export interface ResolvedAddress {
  address: string;
}

export type LookupFn = (hostname: string, opts: { all: true }) => Promise<ResolvedAddress[]>;

export class UnsafeUrlError extends Error {
  constructor(message = "That URL is not allowed from the server.") {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

export class ResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Response exceeded ${maxBytes} byte safety limit.`);
    this.name = "ResponseTooLargeError";
  }
}

// Capture the native fetch reference so Vitest `vi.stubGlobal("fetch", ...)` can
// mock network endpoints without requiring live public DNS in offline CI.
const NATIVE_FETCH = globalThis.fetch;

/**
 * Validates scheme, syntactic private-host rules, AND resolves DNS to ensure
 * no A/AAAA record points at loopback, link-local, RFC1918, NAT64, or ULA IPs.
 */
export async function resolveAndValidateUrl(
  rawUrl: string,
  opts: { allowLocalInDev?: boolean; lookup?: LookupFn } = {},
): Promise<URL> {
  const syntaxOk = opts.allowLocalInDev ? isAllowedAiBaseUrl(rawUrl) : isSafePublicUrl(rawUrl);
  if (!syntaxOk) {
    throw new UnsafeUrlError("URL points to a blocked or non-HTTP(S) address.");
  }

  const u = new URL(rawUrl);
  if (opts.allowLocalInDev && process.env.NODE_ENV !== "production") {
    return u;
  }

  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) {
    return u;
  }

  if (process.env.VITEST && !opts.lookup && globalThis.fetch !== NATIVE_FETCH) {
    return u;
  }

  const resolveFn: LookupFn = opts.lookup ?? ((h, o) => dnsLookup(h, o));
  let records: ResolvedAddress[];
  try {
    records = await resolveFn(host, { all: true });
  } catch {
    throw new UnsafeUrlError("Could not resolve host address.");
  }
  if (!records || records.length === 0) {
    throw new UnsafeUrlError("Host resolved to no addresses.");
  }
  for (const r of records) {
    if (isPrivateHostname(r.address)) {
      throw new UnsafeUrlError("URL resolved to a restricted internal IP address.");
    }
  }
  return u;
}

export interface SafeFetchOptions {
  allowLocalInDev?: boolean;
  maxRedirects?: number;
  lookup?: LookupFn;
  /** Strip sensitive auth headers when following cross-origin redirects. Default true. */
  stripAuthOnCrossOriginRedirect?: boolean;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetch wrapper that validates the target URL (and DNS resolution) AND checks
 * every HTTP redirect hop manually instead of letting fetch auto-follow into
 * internal/metadata endpoints.
 */
export async function safeFetch(
  rawUrl: string,
  init: RequestInit = {},
  opts: SafeFetchOptions = {},
): Promise<Response> {
  const maxRedirects = opts.maxRedirects ?? 3;
  const stripAuth = opts.stripAuthOnCrossOriginRedirect ?? true;

  let currentUrl = (await resolveAndValidateUrl(rawUrl, opts)).toString();
  const initialOrigin = new URL(currentUrl).origin;
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const headers = new Headers(init.headers);
    if (stripAuth && new URL(currentUrl).origin !== initialOrigin) {
      headers.delete("authorization");
      headers.delete("cookie");
    }

    const res = await fetch(currentUrl, {
      ...init,
      method,
      body,
      headers,
      redirect: "manual",
    });

    if (!REDIRECT_STATUSES.has(res.status)) {
      return res;
    }

    if (hop >= maxRedirects) {
      await res.body?.cancel().catch(() => {});
      throw new UnsafeUrlError("Too many redirects.");
    }

    const location = res.headers.get("location");
    await res.body?.cancel().catch(() => {});
    if (!location) {
      throw new UnsafeUrlError("Redirect missing Location header.");
    }

    const nextUrlRaw = new URL(location, currentUrl).toString();
    // Validate the redirect destination with the exact same DNS + IP guard before connecting.
    const nextUrl = await resolveAndValidateUrl(nextUrlRaw, opts);

    if (method !== "GET" && method !== "HEAD") {
      if (res.status === 307 || res.status === 308) {
        if (nextUrl.origin !== initialOrigin) {
          throw new UnsafeUrlError("Cross-origin redirect is not allowed for non-GET requests.");
        }
      } else {
        throw new UnsafeUrlError("Redirect is not allowed for non-GET requests.");
      }
    }

    if (res.status === 303 && method !== "GET" && method !== "HEAD") {
      method = "GET";
      body = undefined;
    }

    currentUrl = nextUrl.toString();
  }

  throw new UnsafeUrlError("Too many redirects.");
}

/**
 * Stream a Response body up to `maxBytes` so malicious or misconfigured remote
 * servers cannot exhaust server memory.
 */
export async function readTextLimited(
  res: Response,
  maxBytes: number,
  mode: "reject" | "truncate" = "reject",
): Promise<string> {
  const cl = res.headers.get("content-length");
  if (mode === "reject" && cl && Number.isFinite(Number(cl)) && Number(cl) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new ResponseTooLargeError(maxBytes);
  }

  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      if (mode === "reject") throw new ResponseTooLargeError(maxBytes);
      return text.slice(0, maxBytes);
    }
    return text;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const parts: string[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      if (total + value.byteLength > maxBytes) {
        if (mode === "reject") {
          await reader.cancel().catch(() => {});
          throw new ResponseTooLargeError(maxBytes);
        }
        const remaining = maxBytes - total;
        if (remaining > 0) {
          parts.push(decoder.decode(value.subarray(0, remaining), { stream: false }));
        }
        await reader.cancel().catch(() => {});
        return parts.join("");
      }

      total += value.byteLength;
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join("");
  } finally {
    reader.releaseLock();
  }
}
