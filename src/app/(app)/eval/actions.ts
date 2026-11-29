"use server";

import { generateWeek, SLOT_SPLIT, type PlannerMember, type PlannerRecipe } from "@/lib/planner";
import { istDateISO, shiftDiaryDate } from "@/lib/date";
import { safeDbError } from "@/lib/errors";
import { computeE2Metrics, computeE3Metrics, type E2Metrics, type E3Metrics } from "@/lib/eval-metrics";
import { requireFullProfile } from "@/lib/profile";
import { createClient } from "@/lib/supabase/server";
import { loadPlanData } from "@/lib/plan-data";

export interface EvalResult {
  runs: number;
  entriesTotal: number;
  /** E1: mean |planned kcal − slot target| / slot target (0 = perfect) */
  meanKcalGapPct: number;
  worstKcalGapPct: number;
  /** E2: IFCT-verified recipe coverage & custom-ai ingredient spread */
  e2: E2Metrics;
  /** E3: last-30d adherence & off-plan intake vs member targets */
  e3: E3Metrics;
  /** E4: diet/allergen violations across all generated entries (target: 0) */
  violations: { recipe: string; member: string; rule: string }[];
  generatedAt: string;
}

/**
 * Deterministic report experiments, no LLM involved:
 *  E1 — macro-energy adherence of generated plans vs each member's slot targets
 *  E2 — verified IFCT vs AI-estimated recipe coverage & custom ingredient divergence
 *  E3 — real-world 30-day plan execution & off-plan craving intake adherence
 *  E4 — hard-constraint compliance (diet rules + allergen safety; target 0)
 */
export async function runEvalAction(): Promise<{ error: string } | { result: EvalResult }> {
  const profile = await requireFullProfile();
  if (profile.role !== "owner") return { error: "Owner only" };

  const supabase = await createClient();
  const { plannerRecipes, members } = await loadPlanData(profile);
  if (plannerRecipes.length === 0 || members.length === 0) {
    return { error: "Need at least one rated recipe and one member with targets." };
  }

  const runs = 5;
  let entriesTotal = 0;
  let gapSum = 0;
  let gapCount = 0;
  let worst = 0;
  const violations: EvalResult["violations"] = [];

  for (let run = 0; run < runs; run++) {
    // Perturb the recipe pool order per run for spread, engine stays deterministic.
    const pool: PlannerRecipe[] = [...plannerRecipes].slice(run % Math.max(1, plannerRecipes.length));
    const entries = generateWeek({ recipes: pool, members, weekStart: "2027-01-04", days: 7 });
    entriesTotal += entries.length;

    for (const e of entries) {
      const eater: PlannerMember | undefined =
        e.memberId == null ? undefined : members.find((m) => m.id === e.memberId);
      const recipe = pool.find((r) => r.id === e.recipeId);
      if (!recipe) continue;

      // E4: constraint compliance
      const checkMember = eater ?? members[0];
      if (recipe.isVeg === false && checkMember.diet === "veg") {
        violations.push({ recipe: recipe.title, member: checkMember.name, rule: "veg breach" });
      }
      const hay = recipe.ingredientNames.join(" ").toLowerCase();
      for (const a of checkMember.allergies) {
        if (hay.includes(a.toLowerCase())) {
          violations.push({ recipe: recipe.title, member: checkMember.name, rule: `allergen: ${a}` });
        }
      }

      // E1: kcal adherence vs slot target of the eater (or family mean for shared)
      const targetKcal = (eater ?? members[0]).targets.kcal * SLOT_SPLIT[e.slot];
      const gap = Math.abs(recipe.kcal - targetKcal) / targetKcal;
      gapSum += gap;
      gapCount += 1;
      worst = Math.max(worst, gap);
    }
  }

  const windowDays = 30;
  const today = istDateISO();
  const sinceDate = shiftDiaryDate(today, -windowDays);
  const memberIds = members.map((m) => m.id);

  const [recipesRes, ingredientsRes, entriesRes, logsRes] = await Promise.all([
    supabase
      .from("recipes")
      .select("source_type, recipe_nutrition(method, kcal, protein_g)"),
    supabase
      .from("ingredients")
      .select("category, household_id, kcal_per_100g, protein_per_100g"),
    supabase
      .from("plan_entries")
      .select("entry_date, status, weekly_plans!inner(household_id)")
      .eq("weekly_plans.household_id", profile.household_id!)
      .gte("entry_date", sinceDate),
    supabase
      .from("intake_logs")
      .select("member_id, logged_on, source, kcal")
      .in("member_id", memberIds)
      .gte("logged_on", sinceDate),
  ]);

  const firstErr = recipesRes.error ?? ingredientsRes.error ?? entriesRes.error ?? logsRes.error;
  if (firstErr) {
    return { error: safeDbError(firstErr, "Could not load evaluation data", "eval.run") };
  }

  const e2 = computeE2Metrics(
    (recipesRes.data ?? []).map((row) => {
      const rawN = Array.isArray(row.recipe_nutrition) ? row.recipe_nutrition[0] : row.recipe_nutrition;
      const n = rawN as { method?: string | null; kcal?: number | null; protein_g?: number | null } | null;
      return {
        sourceType: String(row.source_type ?? "user"),
        method: n?.method === "computed" || n?.method === "ai_estimated" ? n.method : null,
        kcal: n?.kcal == null ? null : Number(n.kcal),
        proteinG: n?.protein_g == null ? null : Number(n.protein_g),
      };
    }),
    (ingredientsRes.data ?? []).map((ing) => ({
      category: ing.category,
      householdId: ing.household_id,
      kcalPer100g: Number(ing.kcal_per_100g),
      proteinPer100g: Number(ing.protein_per_100g),
    })),
  );

  const memberTargetKcalById: Record<string, number> = {};
  for (const m of members) {
    memberTargetKcalById[m.id] = m.targets.kcal;
  }

  const e3 = computeE3Metrics({
    windowDays,
    planEntries: (entriesRes.data ?? []).map((e) => ({
      entryDate: String(e.entry_date),
      status: String(e.status),
    })),
    intakeLogs: (logsRes.data ?? []).map((l) => ({
      memberId: String(l.member_id),
      loggedOn: String(l.logged_on),
      source: String(l.source),
      kcal: Number(l.kcal),
    })),
    memberTargetKcalById,
  });

  const result: EvalResult = {
    runs,
    entriesTotal,
    meanKcalGapPct: Math.round((gapSum / Math.max(1, gapCount)) * 1000) / 10,
    worstKcalGapPct: Math.round(worst * 1000) / 10,
    e2,
    e3,
    violations,
    generatedAt: new Date().toISOString(),
  };

  return { result };
}
