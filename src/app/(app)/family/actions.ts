"use server";

import { revalidatePath } from "next/cache";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { requireFullProfile } from "@/lib/profile";
import { isMissingSchemaError, safeDbError } from "@/lib/errors";
import { createClient } from "@/lib/supabase/server";

export type FamilyActionState = { error: string | null; ok: string | null };

export async function sendMessageAction(
  _prev: FamilyActionState,
  formData: FormData,
): Promise<FamilyActionState> {
  const profile = await requireFullProfile();
  const parsed = z
    .object({
      toMember: z.string().uuid("Select a valid recipient").optional().or(z.literal("")), // "" = whole family
      kind: z.enum(["suggestion", "instruction"]),
      title: z.string().trim().min(2, "Title is required").max(80),
      body: z.string().trim().min(2, "Message is required").max(600),
    })
    .safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid message", ok: null };

  const supabase = await createClient();
  const toMember = parsed.data.toMember || null;
  if (toMember) {
    const { data: recipient } = await supabase
      .from("profiles")
      .select("id")
      .eq("id", toMember)
      .eq("household_id", profile.household_id!)
      .maybeSingle();
    if (!recipient) return { error: "Selected recipient is not in this household.", ok: null };
  }

  const { error } = await supabase.from("messages").insert({
    household_id: profile.household_id!,
    from_member: profile.id,
    to_member: toMember,
    kind: parsed.data.kind,
    title: parsed.data.title,
    body: parsed.data.body,
  });
  if (error) return { error: safeDbError(error, "Could not send note", "family.sendMessage"), ok: null };

  revalidatePath("/family");
  return { error: null, ok: "Sent" };
}

export async function markMessageRead(formData: FormData): Promise<void> {
  await requireFullProfile();
  const id = z.string().uuid().safeParse(formData.get("id"));
  if (!id.success) return;
  const supabase = await createClient();
  // Scoped RPC (migration 0007): only the recipient can mark read, and only
  // read_at — the old row-level UPDATE policy let any member rewrite messages.
  await supabase.rpc("mark_message_read", { msg_id: id.data });
  revalidatePath("/family");
}

export async function rotateInviteCodeAction(): Promise<{
  error: string | null;
  code: string | null;
}> {
  const profile = await requireFullProfile();
  if (profile.role !== "owner") {
    return { error: "Only household owners can rotate the invite code.", code: null };
  }
  const supabase = await createClient();

  const { data: rpcCode, error: rpcError } = await supabase.rpc("rotate_household_invite_code");
  if (!rpcError && typeof rpcCode === "string" && rpcCode.length > 0) {
    revalidatePath("/family");
    return { error: null, code: rpcCode };
  }

  // Fallback before migration 0018 is applied: direct update guarded by created_by = auth.uid().
  if (!rpcError || isMissingSchemaError(rpcError)) {
    const nextCode = randomBytes(8)
      .toString("base64")
      .replace(/[+/]/g, "")
      .slice(0, 10)
      .toUpperCase();
    const { data: updated, error: updateErr } = await supabase
      .from("households")
      .update({ invite_code: nextCode })
      .eq("id", profile.household_id!)
      .eq("created_by", profile.id)
      .select("invite_code")
      .maybeSingle();

    if (updateErr) {
      return { error: safeDbError(updateErr, "Could not rotate invite code", "family.rotateInvite"), code: null };
    }
    if (!updated?.invite_code) {
      return { error: "Only the household creator can rotate the invite code.", code: null };
    }
    revalidatePath("/family");
    return { error: null, code: updated.invite_code };
  }

  return { error: safeDbError(rpcError, "Could not rotate invite code", "family.rotateInvite"), code: null };
}
