import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isAllowedAiBaseUrl,
  isAllowedPushEndpoint,
  isPrivateHostname,
  isSafePublicUrl,
  safeHttpUrl,
} from "./security";
import {
  readTextLimited,
  resolveAndValidateUrl,
  ResponseTooLargeError,
  safeFetch,
  UnsafeUrlError,
} from "./safe-fetch";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("isPrivateHostname", () => {
  it("blocks loopback, private, link-local and CGNAT IPv4", () => {
    for (const host of [
      "localhost",
      "127.0.0.1",
      "10.0.0.5",
      "172.16.4.2",
      "172.31.255.254",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "100.127.255.255",
      "198.18.0.1",
      "0.0.0.0",
    ]) {
      expect(isPrivateHostname(host), host).toBe(true);
    }
  });

  it("blocks IPv6 loopback, ULA, link-local, mapped, NAT64 and 6to4 forms", () => {
    for (const host of [
      "::1",
      "::",
      "0:0:0:0:0:0:0:1",
      "fd00::1",
      "fc00::1",
      "fe80::1",
      "fe80::1%eth0",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "64:ff9b::10.0.0.1",
      "64:ff9b::7f00:1",
      "2002:7f00:1::1",
      "2002:a9fe:a9fe::1",
    ]) {
      expect(isPrivateHostname(host), host).toBe(true);
    }
  });

  it("allows public hostnames and public IPv4/IPv6", () => {
    for (const host of [
      "api.openai.com",
      "api.groq.com",
      "172.32.0.1",
      "100.128.0.1",
      "8.8.8.8",
      "2001:4860:4860::8888",
      "2002:0808:0808::1",
    ]) {
      expect(isPrivateHostname(host), host).toBe(false);
    }
  });
});

describe("isSafePublicUrl", () => {
  it("allows public http(s) URLs", () => {
    expect(isSafePublicUrl("https://api.openai.com/v1")).toBe(true);
    expect(isSafePublicUrl("http://example.com/recipe")).toBe(true);
  });

  it("blocks private hosts and non-http schemes", () => {
    for (const url of [
      "http://localhost:11434/v1",
      "http://127.0.0.1:3000/",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.1.2.3/",
      "https://[::1]/",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "ftp://example.com/",
    ]) {
      expect(isSafePublicUrl(url), url).toBe(false);
    }
  });

  it("rejects malformed input", () => {
    expect(isSafePublicUrl("not a url")).toBe(false);
    expect(isSafePublicUrl("")).toBe(false);
  });
});

describe("isAllowedAiBaseUrl", () => {
  it("allows local endpoints outside production (local Ollama workflow)", () => {
    expect(isAllowedAiBaseUrl("http://localhost:11434/v1")).toBe(true);
    expect(isAllowedAiBaseUrl("http://192.168.1.20:11434/v1")).toBe(true);
  });

  it("still rejects non-http schemes outside production", () => {
    expect(isAllowedAiBaseUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedAiBaseUrl("javascript:alert(1)")).toBe(false);
  });

  it("blocks private endpoints in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(isAllowedAiBaseUrl("http://localhost:11434/v1")).toBe(false);
    expect(isAllowedAiBaseUrl("http://169.254.169.254/latest")).toBe(false);
    expect(isAllowedAiBaseUrl("https://api.groq.com/openai/v1")).toBe(true);
  });
});

describe("safeHttpUrl", () => {
  it("accepts only http(s) URLs (and relative paths when opted in)", () => {
    expect(safeHttpUrl("https://example.com/img.jpg")).toBe("https://example.com/img.jpg");
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(safeHttpUrl("//evil.example/img.png", { allowRelative: true })).toBeNull();
    expect(safeHttpUrl("/icons/icon.svg", { allowRelative: true })).toBe("/icons/icon.svg");
    expect(safeHttpUrl("/icons/icon.svg")).toBeNull();
  });
});

describe("resolveAndValidateUrl & safeFetch (SSRF redirect + DNS protection)", () => {
  it("rejects hostnames that resolve via DNS to private/metadata IPs (e.g. nip.io)", async () => {
    await expect(
      resolveAndValidateUrl("https://169.254.169.254.nip.io/latest", {
        lookup: async () => [{ address: "169.254.169.254" }],
      }),
    ).rejects.toBeInstanceOf(UnsafeUrlError);

    await expect(
      resolveAndValidateUrl("https://rebind.example.com/", {
        lookup: async () => [{ address: "93.184.216.34" }, { address: "::ffff:127.0.0.1" }],
      }),
    ).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("blocks HTTP redirects targeting cloud metadata or localhost", async () => {
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
      if (url.startsWith("https://public.example/reel")) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        });
      }
      return new Response("SHOULD NOT BE CALLED", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      safeFetch("https://public.example/reel", {}, { lookup: async () => [{ address: "93.184.216.34" }] }),
    ).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.redirect).toBe("manual");
  });

  it("follows safe public redirects and strips Authorization on cross-origin hops", async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      calls.push({ url, auth: h.get("authorization") });
      if (url === "https://start.example/a") {
        return new Response(null, { status: 302, headers: { location: "https://cdn.example/b" } });
      }
      return new Response("ok", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await safeFetch(
      "https://start.example/a",
      { headers: { Authorization: "Bearer secret-key" } },
      { lookup: async () => [{ address: "93.184.216.34" }] },
    );

    expect(res.status).toBe(200);
    expect(calls).toEqual([
      { url: "https://start.example/a", auth: "Bearer secret-key" },
      { url: "https://cdn.example/b", auth: null },
    ]);
  });

  it("enforces maxRedirects and blocks cross-origin POST redirects", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://a.example/loop" } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      safeFetch("https://a.example/loop", {}, { maxRedirects: 2, lookup: async () => [{ address: "93.184.216.34" }] }),
    ).rejects.toBeInstanceOf(UnsafeUrlError);

    await expect(
      safeFetch(
        "https://a.example/chat",
        { method: "POST", body: "{}" },
        { lookup: async () => [{ address: "93.184.216.34" }] },
      ),
    ).rejects.toBeInstanceOf(UnsafeUrlError);
  });
});

describe("readTextLimited", () => {
  it("rejects responses exceeding byte limit in reject mode", async () => {
    const big = new Response("a".repeat(2048), { headers: { "Content-Length": "2048" } });
    await expect(readTextLimited(big, 1024, "reject")).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it("truncates streamed HTML safely in truncate mode", async () => {
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("<html><title>Test</title>"));
        c.enqueue(new TextEncoder().encode("x".repeat(500)));
        c.close();
      },
    });
    const res = new Response(stream);
    const out = await readTextLimited(res, 25, "truncate");
    expect(out).toBe("<html><title>Test</title>");
  });
});

describe("isAllowedPushEndpoint", () => {
  it("accepts the major push services", () => {
    for (const url of [
      "https://fcm.googleapis.com/fcm/send/abc",
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://web.push.apple.com/abc",
      "https://wns2-par02p.notify.windows.com/w/?token=abc",
    ]) {
      expect(isAllowedPushEndpoint(url), url).toBe(true);
    }
  });

  it("rejects arbitrary hosts and non-https endpoints", () => {
    for (const url of [
      "https://evil.example.com/push",
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com.evil.example.com/push",
      "not a url",
    ]) {
      expect(isAllowedPushEndpoint(url), url).toBe(false);
    }
  });
});
