"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { encryptSecret, decryptSecret } from "@/lib/crypto";
import { testProviderCreds } from "@/lib/ai/provider";
import { getUser } from "@/lib/profile";
import { createClient } from "@/lib/supabase/server";
import { checkRate, rateLimited } from "@/lib/rate-limit";
import { isAllowedAiBaseUrl } from "@/lib/security";
import { isMissingSchemaError, safeDbError } from "@/lib/errors";
import { CHAT_LANGUAGE_CODES } from "@/lib/ai/assistant/languages";

export type ProviderActionState = { error: string | null; ok: string | null };

/** How many BYO providers a member may keep at once. */
const MAX_PROVIDERS = 10;

const providerFormSchema = z.object({
  label: z.string().trim().min(2, "Label is required").max(40),
  base_url: z
    .string()
    .trim()
    .url("Base URL must be a valid URL")
    .max(200)
    .refine(
      isAllowedAiBaseUrl,
      "That base URL resolves to a private address — use a public http(s) endpoint.",
    ),
  model: z.string().trim().min(1, "Model is required").max(80),
  api_key: z.string().trim().min(8, "API key looks too short").max(300),
  /** Optional JSON array from the fetched-models picker; the primary `model` is the default. */
  models_json: z.string().optional(),
  /** Optional JSON array of starred model ids (subset of the catalog). */
  favorite_models_json: z.string().optional(),
});

/** Parses the picker's JSON payload into a clean, deduped model-id list. */
function parseFavoritesList(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    const list = Array.isArray(arr)
      ? arr.filter((m): m is string => typeof m === "string" && m.trim().length > 0 && m.length <= 120)
      : [];
    return [...new Set(list.map((m) => m.trim()))].slice(0, 80);
  } catch {
    return [];
  }
}

function parseModelsList(raw: string | undefined, primaryModel: string): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    const list = Array.isArray(arr)
      ? arr.filter((m): m is string => typeof m === "string" && m.trim().length > 0 && m.length <= 120)
      : [];
    const set = new Set([primaryModel, ...list.map((m) => m.trim())]);
    return [...set].slice(0, 80);
  } catch {
    return [];
  }
}

export async function addAiProvider(
  _prev: ProviderActionState,
  formData: FormData,
): Promise<ProviderActionState> {
  const user = await getUser();
  if (!user) return { error: "Not signed in", ok: null };

  const parsed = providerFormSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input", ok: null };

  const supabase = await createClient();
  const { count } = await supabase
    .from("ai_providers")
    .select("id", { count: "exact", head: true })
    .eq("user_id", user.id);
  if ((count ?? 0) >= MAX_PROVIDERS) {
    return {
      error: `You can save up to ${MAX_PROVIDERS} providers — delete one you no longer use first.`,
      ok: null,
    };
  }

  const { error } = await supabase.from("ai_providers").insert({
    user_id: user.id,
    label: parsed.data.label,
    base_url: parsed.data.base_url.replace(/\/+$/, ""),
    model: parsed.data.model,
    models: parseModelsList(parsed.data.models_json, parsed.data.model),
    favorite_models: parseFavoritesList(parsed.data.favorite_models_json),
    api_key_encrypted: encryptSecret(parsed.data.api_key),
    is_default: (count ?? 0) === 0,
  });
  if (error) {
    const message = /models|favorite_models/i.test(error.message) && isMissingSchemaError(error)
      ? "Model catalogs need migrations 0012 + 0013 — run supabase/migrations/0012_provider_models.sql and 0013_favorite_models.sql in the Supabase SQL editor."
      : error.code === "23505"
        ? "That label is already used by another provider."
        : safeDbError(error, "Could not add AI provider", "settings.addProvider");
    return { error: message, ok: null };
  }

  revalidatePath("/settings");
  return { error: null, ok: `${parsed.data.label} added` };
}

/** Persists the assistant's reply language (chat panel + Settings). */
export async function saveChatLanguage(
  language: string,
): Promise<{ ok: boolean; error?: string }> {
  const user = await getUser();
  if (!user) return { ok: false, error: "Not signed in" };
  const parsed = z.string().trim().max(20).safeParse(language);
  if (!parsed.success || !(CHAT_LANGUAGE_CODES as readonly string[]).includes(parsed.data)) {
    return { ok: false, error: "Pick a language from the list." };
  }
  const supabase = await createClient();
  const { error } = await supabase
    .from("profiles")
    .update({ chat_language: parsed.data })
    .eq("id", user.id);
  if (error) return { ok: false, error: safeDbError(error, "Could not save reply language", "settings.chatLanguage") };
  revalidatePath("/settings");
  return { ok: true };
}

/** Toggles assistant privacy mode (weights/allergies never reach the AI provider). */
export async function saveAssistantPrivacyMode(
  enabled: boolean,
): Promise<{ ok: boolean; error?: string }> {
  const user = await getUser();
  if (!user) return { ok: false, error: "Not signed in" };
  const parsed = z.boolean().safeParse(enabled);
  if (!parsed.success) return { ok: false, error: "Invalid toggle value." };
  const supabase = await createClient();
  const { error } = await supabase
    .from("profiles")
    .update({ assistant_privacy_mode: parsed.data })
    .eq("id", user.id);
  if (error) {
    // Migration gap: the column doesn't exist yet — name the exact file to run.
    if (isMissingSchemaError(error, "assistant_privacy_mode")) {
      return {
        ok: false,
        error: "Privacy mode isn't installed yet — run supabase/migrations/0015_assistant_privacy_mode.sql in the Supabase SQL editor first.",
      };
    }
    return { ok: false, error: safeDbError(error, "Could not update privacy mode", "settings.privacyMode") };
  }
  revalidatePath("/settings");
  return { ok: true };
}

const updateProviderSchema = providerFormSchema.extend({
  id: z.string().uuid(),
  api_key: z
    .string()
    .trim()
    .max(300)
    .optional()
    .refine((v) => !v || v.length >= 8, "API key looks too short"),
});

/** Edit label/endpoint/model (and optionally rotate the key) in place. */
export async function updateAiProvider(
  _prev: ProviderActionState,
  formData: FormData,
): Promise<ProviderActionState> {
  const user = await getUser();
  if (!user) return { error: "Not signed in", ok: null };

  const parsed = updateProviderSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input", ok: null };
  const v = parsed.data;

  const supabase = await createClient();
  const { data: existing } = await supabase
    .from("ai_providers")
    .select("id")
    .eq("id", v.id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!existing) return { error: "Provider not found", ok: null };

  const { error } = await supabase
    .from("ai_providers")
    .update({
      label: v.label,
      base_url: v.base_url.replace(/\/+$/, ""),
      model: v.model,
      models: parseModelsList(v.models_json, v.model),
      favorite_models: parseFavoritesList(v.favorite_models_json),
      ...(v.api_key ? { api_key_encrypted: encryptSecret(v.api_key) } : {}),
    })
    .eq("id", v.id)
    .eq("user_id", user.id);
  if (error) {
    const message =
      error.code === "23505" || error.message.includes("duplicate")
        ? "That label is already used by another provider."
        : /models|favorite_models/i.test(error.message) && isMissingSchemaError(error)
          ? "Model catalogs need migrations 0012 + 0013 — run supabase/migrations/0012_provider_models.sql and 0013_favorite_models.sql in the Supabase SQL editor."
          : safeDbError(error, "Could not update AI provider", "settings.updateProvider");
    return { error: message, ok: null };
  }

  revalidatePath("/settings");
  revalidatePath(`/settings/providers/${v.id}`);
  redirect("/settings");
}

export async function setDefaultAiProvider(formData: FormData): Promise<void> {
  const user = await getUser();
  const id = z.string().uuid().safeParse(formData.get("id"));
  if (!user || !id.success) return;

  const supabase = await createClient();
  const { data: target } = await supabase
    .from("ai_providers")
    .select("id")
    .eq("id", id.data)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!target) return;

  await supabase.from("ai_providers").update({ is_default: false }).eq("user_id", user.id);
  await supabase.from("ai_providers").update({ is_default: true }).eq("id", target.id).eq("user_id", user.id);
  revalidatePath("/settings");
}

export async function deleteAiProvider(formData: FormData): Promise<void> {
  const user = await getUser();
  const id = z.string().uuid().safeParse(formData.get("id"));
  if (!user || !id.success) return;

  const supabase = await createClient();
  await supabase.from("ai_providers").delete().eq("id", id.data).eq("user_id", user.id);
  revalidatePath("/settings");
}

/** Live check against a stored provider (key decrypted server-side only). */
export async function testSavedProvider(
  id: string,
): Promise<{ ok: true; latencyMs: number } | { ok: false; error: string }> {
  const user = await getUser();
  if (!user) return { ok: false, error: "Not signed in" };
  if (!checkRate(`test:${user.id}`, 10, 60 * 60 * 1000)) return { ok: false, error: rateLimited(10, 60 * 60 * 1000) };

  const supabase = await createClient();
  const { data: row } = await supabase
    .from("ai_providers")
    .select("label, base_url, api_key_encrypted, model")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!row) return { ok: false, error: "Provider not found" };

  try {
    return await testProviderCreds(row.base_url, decryptSecret(row.api_key_encrypted), row.model, {
      userId: user.id,
      providerId: id,
      providerLabel: row.label,
    });
  } catch {
    return { ok: false, error: "Could not decrypt the stored key — re-add the provider." };
  }
}

/** Live check with the values currently in the edit form (blank key = stored key). */
export async function testProviderUpdate(
  id: string,
  base_url: string,
  model: string,
  api_key?: string,
): Promise<{ ok: true; latencyMs: number } | { ok: false; error: string }> {
  const user = await getUser();
  if (!user) return { ok: false, error: "Not signed in" };
  if (!checkRate(`test:${user.id}`, 20, 60 * 60 * 1000)) {
    return { ok: false, error: rateLimited(20, 60 * 60 * 1000) };
  }

  const parsedId = z.string().uuid().safeParse(id);
  const url = z.string().trim().url().safeParse(base_url);
  if (!parsedId.success || !url.success || !model.trim()) {
    return { ok: false, error: "Fill base URL and model first" };
  }
  if (!isAllowedAiBaseUrl(url.data)) {
    return {
      ok: false,
      error: "That base URL resolves to a private address — use a public http(s) endpoint.",
    };
  }

  const supabase = await createClient();
  const { data: row } = await supabase
    .from("ai_providers")
    .select("label, api_key_encrypted")
    .eq("id", parsedId.data)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!row) return { ok: false, error: "Provider not found" };

  try {
    const key = api_key?.trim() ? api_key.trim() : decryptSecret(row.api_key_encrypted);
    return await testProviderCreds(url.data.replace(/\/+$/, ""), key, model.trim(), {
      userId: user.id,
      providerId: parsedId.data,
      providerLabel: row.label,
    });
  } catch {
    return { ok: false, error: "Could not decrypt the stored key — enter a new key." };
  }
}

/** Live check for unsaved credentials (the "Test" button on the add form). */
export async function testRawProvider(
  base_url: string,
  api_key: string,
  model: string,
): Promise<{ ok: true; latencyMs: number } | { ok: false; error: string }> {
  const user = await getUser();
  if (!user) return { ok: false, error: "Not signed in" };
  if (!checkRate(`testraw:${user.id}`, 10, 60 * 60 * 1000)) return { ok: false, error: rateLimited(10, 60 * 60 * 1000) };
  const url = z.string().trim().url().safeParse(base_url);
  if (!url.success || api_key.length < 8 || !model.trim()) {
    return { ok: false, error: "Fill base URL, API key and model first" };
  }
  if (!isAllowedAiBaseUrl(url.data)) {
    return {
      ok: false,
      error: "That base URL resolves to a private address — use a public http(s) endpoint.",
    };
  }
  return testProviderCreds(url.data, api_key, model.trim(), {
    userId: user.id,
    providerId: null,
    providerLabel: "Unsaved provider",
  });
}
