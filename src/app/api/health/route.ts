import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { vapidConfigured } from "@/lib/push-send";

/**
 * Lightweight unauthenticated readiness probe for uptime monitors and deploys.
 * Never returns secret values or user/household PII — checks only config
 * presence and read reachability against the public catalog (`ingredients`).
 */
export async function GET() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  const config = {
    supabaseConfigured: Boolean(url && anonKey),
    pushConfigured: vapidConfigured(),
    cronConfigured: Boolean(process.env.CRON_SECRET),
    demoAiConfigured: Boolean(process.env.DEMO_LLM_API_KEY),
  };

  let dbOk = false;
  let dbLatencyMs: number | null = null;

  if (url && anonKey) {
    const started = Date.now();
    try {
      const client = createSupabaseClient(url, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { error } = await client
        .from("ingredients")
        .select("id")
        .is("household_id", null)
        .limit(1)
        .abortSignal(AbortSignal.timeout(4000));
      dbLatencyMs = Date.now() - started;
      dbOk = !error;
    } catch {
      dbLatencyMs = Date.now() - started;
      dbOk = false;
    }
  }

  const healthy = config.supabaseConfigured && dbOk;
  return NextResponse.json(
    {
      ok: healthy,
      status: healthy ? "healthy" : "degraded",
      checks: {
        db: { ok: dbOk, latencyMs: dbLatencyMs },
        config,
      },
      timestamp: new Date().toISOString(),
    },
    {
      status: healthy ? 200 : 503,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
