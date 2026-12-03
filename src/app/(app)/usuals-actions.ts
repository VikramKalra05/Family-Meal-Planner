"use server";

import { revalidatePath } from "next/cache";
import { requireFullProfile } from "@/lib/profile";
import { createClient } from "@/lib/supabase/server";
import { safeDbError } from "@/lib/errors";
import { deleteUsualSchema, logUsualSchema, saveUsualSchema } from "@/lib/usual-schemas";
import {
  deriveUsualFromIntake,
  hasUsualCapacity,
  MAX_USUALS_PER_MEMBER,
  type MealTemplate,
} from "@/lib/usuals";
import type { IntakeEditState } from "./intake-actions";

const init: IntakeEditState = { error: null, ok: null, ts: 0 };
const fail = (message: string): IntakeEditState => ({ ...init, error: message });
const done = (message: string): IntakeEditState => ({ error: null, ok: message, ts: Date.now() });

/** Creates or updates one of the caller's own templates; identity never comes from the form. */
export async function saveUsualAction(
  _prev: IntakeEditState,
  formData: FormData,
): Promise<IntakeEditState> {
  const profile = await requireFullProfile();
  const parsed = saveUsualSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check this usual and try again");
  if (profile.role === "staff") return fail("Usuals are available for family members only");
  const v = parsed.data;
  const draft = deriveUsualFromIntake(
    [{
      description: v.description || null,
      kcal: v.kcal,
      protein_g: v.proteinG,
      carbs_g: v.carbsG,
      fat_g: v.fatG,
      fiber_g: v.fiberG,
    }],
    v.slot,
    v.label,
  );

  const supabase = await createClient();
  const { data: existing, error: lookupError } = await supabase
    .from("meal_templates")
    .select("id")
    .eq("member_id", profile.id)
    .eq("household_id", profile.household_id!)
    .eq("label", draft.label)
    .eq("slot", draft.slot)
    .maybeSingle();
  if (lookupError) return fail(safeDbError(lookupError, "Could not save this usual", "usuals.lookup"));

  if (!existing) {
    const { count, error: countError } = await supabase
      .from("meal_templates")
      .select("id", { count: "exact", head: true })
      .eq("member_id", profile.id)
      .eq("household_id", profile.household_id!);
    if (countError) return fail(safeDbError(countError, "Could not save this usual", "usuals.count"));
    if (!hasUsualCapacity(count ?? 0, false)) {
      return fail(`You can save up to ${MAX_USUALS_PER_MEMBER} usuals. Reuse an existing name to update one instead.`);
    }
  }

  const { error } = await supabase.from("meal_templates").upsert(
    {
      member_id: profile.id,
      household_id: profile.household_id!,
      label: draft.label,
      slot: draft.slot,
      description: draft.description,
      kcal: draft.kcal,
      protein_g: draft.protein_g,
      carbs_g: draft.carbs_g,
      fat_g: draft.fat_g,
      fiber_g: draft.fiber_g,
    },
    { onConflict: "member_id,label,slot" },
  );
  if (error) return fail(safeDbError(error, "Could not save this usual", "usuals.save"));

  revalidatePath("/");
  return done(existing ? `Updated ${draft.label}` : `Saved ${draft.label}`);
}

/** Deletes one of the caller's templates; RLS and the explicit filters agree. */
export async function deleteUsualAction(
  _prev: IntakeEditState,
  formData: FormData,
): Promise<IntakeEditState> {
  const profile = await requireFullProfile();
  const parsed = deleteUsualSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "That usual is no longer available");
  if (profile.role === "staff") return fail("Usuals are available for family members only");

  const supabase = await createClient();
  const { error } = await supabase
    .from("meal_templates")
    .delete()
    .eq("id", parsed.data.usualId)
    .eq("member_id", profile.id)
    .eq("household_id", profile.household_id!);
  if (error) return fail(safeDbError(error, "Could not remove this usual", "usuals.delete"));

  revalidatePath("/");
  return done("Usual removed");
}

/** Logs the server-loaded template once; no form macros and no AI provider involved. */
export async function logUsualAction(
  _prev: IntakeEditState,
  formData: FormData,
): Promise<IntakeEditState> {
  const profile = await requireFullProfile();
  const parsed = logUsualSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "That usual is no longer available");
  if (profile.role === "staff") return fail("Usuals are available for family members only");

  const supabase = await createClient();
  const { data, error: lookupError } = await supabase
    .from("meal_templates")
    .select("id, label, slot, description, kcal, protein_g, carbs_g, fat_g, fiber_g, times_used")
    .eq("id", parsed.data.usualId)
    .eq("member_id", profile.id)
    .eq("household_id", profile.household_id!)
    .maybeSingle();
  if (lookupError) return fail(safeDbError(lookupError, "Could not log this usual", "usuals.load"));
  if (!data) return fail("That usual was not found or does not belong to you");
  const template = data as unknown as MealTemplate;

  const { error: insertError } = await supabase.from("intake_logs").insert({
    member_id: profile.id,
    logged_on: parsed.data.date,
    slot: template.slot,
    description: template.description ?? template.label,
    kcal: Number(template.kcal),
    protein_g: Number(template.protein_g),
    carbs_g: Number(template.carbs_g),
    fat_g: Number(template.fat_g),
    fiber_g: template.fiber_g == null ? null : Number(template.fiber_g),
    source: "usual",
  });
  if (insertError) return fail(safeDbError(insertError, "Could not log this usual", "usuals.log"));

  const { error: usageError } = await supabase
    .from("meal_templates")
    .update({
      times_used: Number(template.times_used) + 1,
      last_used_at: new Date().toISOString(),
    })
    .eq("id", template.id)
    .eq("member_id", profile.id)
    .eq("household_id", profile.household_id!);
  revalidatePath("/");

  if (usageError) {
    safeDbError(usageError, "Could not update usual usage", "usuals.usage");
    return done(`Logged ${template.label}. Its usage count was not updated.`);
  }
  return done(`Logged ${template.label}`);
}
