import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockFrom, mockAbortSignal } = vi.hoisted(() => {
  const mockAbortSignal = vi.fn();
  const mockLimit = vi.fn(() => ({ abortSignal: mockAbortSignal }));
  const mockIs = vi.fn(() => ({ limit: mockLimit }));
  const mockSelect = vi.fn(() => ({ is: mockIs }));
  const mockFrom = vi.fn(() => ({ select: mockSelect }));
  return { mockAbortSignal, mockFrom };
});

vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(() => ({ from: mockFrom })),
}));

vi.mock("@/lib/push-send", () => ({
  vapidConfigured: vi.fn(() => true),
}));

import { GET } from "./route";

describe("GET /api/health", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "super-secret-anon-key-value";
    process.env.CRON_SECRET = "super-secret-cron-value";
    process.env.DEMO_LLM_API_KEY = "super-secret-demo-llm-value";
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it("returns 200 healthy with config booleans and no secret leakage", async () => {
    mockAbortSignal.mockResolvedValueOnce({ data: [{ id: "ing-1" }], error: null });

    const res = await GET();
    const body = await res.json();
    const raw = JSON.stringify(body);

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(body.ok).toBe(true);
    expect(body.status).toBe("healthy");
    expect(body.checks.db.ok).toBe(true);
    expect(typeof body.checks.db.latencyMs).toBe("number");
    expect(body.checks.config).toEqual({
      supabaseConfigured: true,
      pushConfigured: true,
      cronConfigured: true,
      demoAiConfigured: true,
    });
    expect(raw).not.toContain("super-secret-anon-key-value");
    expect(raw).not.toContain("super-secret-cron-value");
    expect(raw).not.toContain("super-secret-demo-llm-value");
  });

  it("returns 503 degraded when DB query fails", async () => {
    mockAbortSignal.mockResolvedValueOnce({ data: null, error: { message: "timeout" } });

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.status).toBe("degraded");
    expect(body.checks.db.ok).toBe(false);
  });

  it("returns 503 degraded when Supabase env vars are missing", async () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.status).toBe("degraded");
    expect(body.checks.config.supabaseConfigured).toBe(false);
    expect(mockFrom).not.toHaveBeenCalled();
  });
});
