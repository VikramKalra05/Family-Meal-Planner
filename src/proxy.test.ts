import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockGetUser } = vi.hoisted(() => ({
  mockGetUser: vi.fn(),
}));

vi.mock("@supabase/ssr", () => ({
  createServerClient: vi.fn(() => ({
    auth: { getUser: mockGetUser },
  })),
}));

import proxy, { config } from "./proxy";

describe("proxy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
    mockGetUser.mockResolvedValue({ data: { user: null } });
  });

  it("redirects unauthenticated page requests to /login", async () => {
    const res = await proxy(new NextRequest("http://localhost:3000/week"));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("http://localhost:3000/login");
  });

  it("lets unauthenticated API routes and /api/push/tick reach their handlers", async () => {
    for (const path of ["/api/health", "/api/push/tick", "/api/ai/chat", "/api/gym/sync"]) {
      const res = await proxy(new NextRequest(`http://localhost:3000${path}`));
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("redirects signed-in users away from /login", async () => {
    mockGetUser.mockResolvedValueOnce({ data: { user: { id: "user-1" } } });
    const res = await proxy(new NextRequest("http://localhost:3000/login"));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("http://localhost:3000/");
  });

  it("excludes sw.js and manifest.webmanifest from the proxy matcher", () => {
    const pattern = new RegExp(`^${config.matcher[0]}$`);
    expect(pattern.test("/sw.js")).toBe(false);
    expect(pattern.test("/manifest.webmanifest")).toBe(false);
    expect(pattern.test("/icons/icon-192.png")).toBe(false);
    expect(pattern.test("/week")).toBe(true);
  });
});
