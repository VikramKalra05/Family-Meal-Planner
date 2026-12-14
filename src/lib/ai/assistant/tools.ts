import type { ActivityLevel, Goal, Profile } from "@/lib/db-types";
import { firstEmbed } from "@/lib/supabase/embed";
import { createClient } from "@/lib/supabase/server";
import {
  aggregateIngredients,
  buildShoppingList,
  candidatesFor,
  generateWeek,
  ingredientNamesFromItems,
  isRecipeSafeFor,
  mondayOf,
  portionFor,
  sharedDiet,
  type PlannerMember,
  type PlannerRecipe,
  type SlotKey,
} from "@/lib/planner";
import { loadPlanData, loadPantry } from "@/lib/plan-data";
import { getGymDayTargets } from "@/lib/gym/data";
import { calculateTargets } from "@/lib/nutrition/engine";
import { ageFromDob } from "@/lib/age";
import { healthTags } from "@/lib/nutrition/health";
import { weightTrend, progressPct, projectTargetDate } from "@/lib/weight";
import { istDateISO, istHour } from "@/lib/date";
import { safeDbError } from "@/lib/errors";
import { deleteRecipeMedia, insertRecipeMedia } from "@/lib/recipe-media";
import { memberLabels, targetMemberAlias } from "./labels";
import { chatJson, ProviderError, type ResolvedProvider } from "@/lib/ai/provider";
import { MEAL_PARSE_SYSTEM, intakeDescription, mealParseSchema, type MealParseItem } from "@/lib/ai/meal-parse";
import { importDraftRecipe } from "@/app/(app)/recipes/from-reel/actions";
import type { AssistantAction } from "./schema";

/**
 * Executors for the assistant's whitelisted actions. Everything runs through
 * the request-scoped (RLS) Supabase client, so the assistant can never read
 * or write anything the signed-in member couldn't. Mutations re-validate in
 * the /act route via the same zod schema before reaching these functions.
 *
 * Logic mirrors the existing server actions but without their redirect()
 * endings — those are navigation conveniences that would kill an API caller.
 */

export interface ToolOutcome {
  ok: boolean;
  /** Human-readable line for the chat thread / confirmation result. */
  message: string;
}

export interface ReadResult extends ToolOutcome {
  /** Compact JSON fed back to the model (and shown as a chip in the UI). */
  data?: unknown;
}

// ── Read executors ──────────────────────────────────────────────────────────

export async function executeReadAction(action: AssistantAction, profile: Profile): Promise<ReadResult> {
  const supabase = await createClient();

  switch (action.action) {
    case "query_week": {
      const weekStart = mondayOf(action.week_start ?? istDateISO());
      // recipe_nutrition hangs off recipes (no direct FK from plan_entries) —
      // the embed must go through recipes or PostgREST rejects the whole query.
      const { data: plan } = await supabase
        .from("weekly_plans")
        .select(
          "week_start, plan_entries(id, entry_date, slot, member_id, member_portions, status, recipe_id, recipes(title, recipe_nutrition(kcal, protein_g)))",
        )
        .eq("household_id", profile.household_id!)
        .eq("week_start", weekStart)
        .maybeSingle();
      if (!plan) return { ok: true, message: `No plan exists for the week of ${weekStart}`, data: { week_start: weekStart, planned: false } };

      const { data: memberRows } = await supabase
        .from("profiles")
        .select("id, display_name")
        .eq("household_id", profile.household_id!);
      // Privacy: aliases only — real names never reach the model.
      const names = memberLabels(
        (memberRows ?? []).map((m) => ({ id: m.id, display_name: m.display_name })),
        profile.id,
      );

      type Entry = {
        id: string;
        entry_date: string;
        slot: string;
        member_id: string | null;
        member_portions: Record<string, number> | null;
        status: string;
        recipe_id: string;
        recipes: {
          title: string;
          recipe_nutrition: { kcal: number; protein_g: number } | { kcal: number; protein_g: number }[] | null;
        } | null;
      };
      const entries = (plan.plan_entries ?? []) as unknown as Entry[];
      const byDay = new Map<string, unknown[]>();
      for (const e of entries) {
        const eater = e.member_id ? (names.get(e.member_id) ?? "member") : "family (shared)";
        const portion = e.member_id ? (e.member_portions ?? {})[e.member_id] ?? 1 : null;
        const nut = firstEmbed(e.recipes?.recipe_nutrition);
        const kcal = nut?.kcal != null ? Number(nut.kcal) : null;
        const list = byDay.get(e.entry_date) ?? [];
        list.push({
          entry_id: e.id,
          recipe_id: e.recipe_id,
          slot: e.slot,
          who: eater,
          dish: e.recipes?.title ?? "?",
          kcal: kcal != null ? (portion != null ? Math.round(kcal * portion) : Math.round(kcal)) : null,
          status: e.status,
        });
        byDay.set(e.entry_date, list);
      }
      return {
        ok: true,
        message: `Checked the plan for the week of ${weekStart}`,
        data: { week_start: weekStart, days: Object.fromEntries(byDay) },
      };
    }

    case "query_today": {
      const today = istDateISO();
      const [entriesRes, intakeRes] = await Promise.all([
        supabase
          .from("weekly_plans")
          .select("plan_entries(id, slot, member_id, member_portions, status, recipes(title, recipe_nutrition(kcal, protein_g)))")
          .eq("household_id", profile.household_id!)
          .eq("plan_entries.entry_date", today)
          .lte("week_start", today)
          .gte("week_start", new Date(Date.parse(today) - 6 * 86400000).toISOString().slice(0, 10))
          .maybeSingle(),
        supabase
          .from("intake_logs")
          .select("id, logged_on, slot, description, kcal, protein_g, carbs_g, fat_g, fiber_g, source")
          .eq("member_id", profile.id)
          .eq("logged_on", today),
      ]);
      type Entry = {
        id: string;
        slot: string;
        member_id: string | null;
        member_portions: Record<string, number> | null;
        status: string;
        recipes: {
          title: string;
          recipe_nutrition: { kcal: number; protein_g: number } | { kcal: number; protein_g: number }[] | null;
        } | null;
      };
      const entries = ((entriesRes?.data as { plan_entries: Entry[] } | null)?.plan_entries ?? []).filter(
        (e) => e.member_id === null || e.member_id === profile.id,
      );
      const intake = intakeRes.data ?? [];
      const eaten = intake.reduce((s, l) => s + Number(l.kcal), 0);
      const targets = await getGymDayTargets(profile, today);
      return {
        ok: true,
        message: "Checked today's plan and intake",
        data: {
          today,
          targets,
          planned: entries.map((e) => {
            const portion = e.member_id ? (e.member_portions ?? {})[e.member_id] ?? 1 : null;
            const nut = firstEmbed(e.recipes?.recipe_nutrition);
            const kcal = nut?.kcal != null ? Number(nut.kcal) : null;
            return {
              entry_id: e.id,
              slot: e.slot,
              dish: e.recipes?.title ?? "?",
              who: e.member_id ? "me" : "family (shared)",
              kcal: kcal != null ? (portion != null ? Math.round(kcal * portion) : Math.round(kcal)) : null,
              status: e.status,
            };
          }),
          eaten_today: {
            kcal: Math.round(eaten),
            protein_g: Math.round(intake.reduce((s, l) => s + Number(l.protein_g ?? 0), 0)),
            carbs_g: Math.round(intake.reduce((s, l) => s + Number(l.carbs_g ?? 0), 0)),
            fat_g: Math.round(intake.reduce((s, l) => s + Number(l.fat_g ?? 0), 0)),
            fiber_g: Math.round(intake.reduce((s, l) => s + Number(l.fiber_g ?? 0), 0)),
            remaining_kcal: targets ? Math.round(targets.kcal - eaten) : null,
            items: intake.map((l) => ({
              item_id: l.id,
              slot: l.slot,
              what: l.description,
              kcal: Math.round(Number(l.kcal)),
              protein_g: Math.round(Number(l.protein_g ?? 0)),
              carbs_g: Math.round(Number(l.carbs_g ?? 0)),
              fat_g: Math.round(Number(l.fat_g ?? 0)),
              fiber_g: l.fiber_g == null ? null : Math.round(Number(l.fiber_g)),
              source: l.source,
            })),
          },
        },
      };
    }

    case "query_intake_day": {
      const date = action.date ?? istDateISO();
      const { data } = await supabase
        .from("intake_logs")
        .select("id, logged_on, slot, description, kcal, protein_g, carbs_g, fat_g, fiber_g, source")
        .eq("member_id", profile.id)
        .eq("logged_on", date)
        .order("created_at");
      const items = (data ?? []).map((l) => ({
        item_id: l.id,
        slot: l.slot,
        what: l.description,
        kcal: Math.round(Number(l.kcal)),
        protein_g: Math.round(Number(l.protein_g ?? 0)),
        carbs_g: Math.round(Number(l.carbs_g ?? 0)),
        fat_g: Math.round(Number(l.fat_g ?? 0)),
        fiber_g: l.fiber_g == null ? null : Math.round(Number(l.fiber_g)),
        source: l.source,
      }));
      const targets = await getGymDayTargets(profile, date);
      const sum = (key: "kcal" | "protein_g" | "carbs_g" | "fat_g" | "fiber_g") =>
        Math.round(items.reduce((s, i) => s + Number(i[key] ?? 0), 0));
      return {
        ok: true,
        message: `Checked intake for ${date}`,
        data: {
          date,
          totals: {
            kcal: sum("kcal"),
            protein_g: sum("protein_g"),
            carbs_g: sum("carbs_g"),
            fat_g: sum("fat_g"),
            fiber_g: sum("fiber_g"),
          },
          targets,
          remaining_kcal: targets ? Math.round(targets.kcal - sum("kcal")) : null,
          items,
        },
      };
    }

    case "query_intake_history": {
      const days = action.days ?? 7;
      const since = new Date(Date.parse(istDateISO()) - (days - 1) * 86400000).toISOString().slice(0, 10);
      const { data } = await supabase
        .from("intake_logs")
        .select("logged_on, kcal, protein_g, carbs_g, fat_g, fiber_g")
        .eq("member_id", profile.id)
        .gte("logged_on", since)
        .order("logged_on");
      const targets = await getGymDayTargets(profile, istDateISO());
      const byDay = new Map<string, { kcal: number; protein: number; carbs: number; fat: number; fiber: number }>();
      for (const row of data ?? []) {
        const d = byDay.get(row.logged_on) ?? { kcal: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 };
        d.kcal += Number(row.kcal);
        d.protein += Number(row.protein_g ?? 0);
        d.carbs += Number(row.carbs_g ?? 0);
        d.fat += Number(row.fat_g ?? 0);
        d.fiber += Number(row.fiber_g ?? 0);
        byDay.set(row.logged_on, d);
      }
      const perDay = await Promise.all(
        [...byDay.entries()].map(async ([day, v]) => {
          const dayTarget = await getGymDayTargets(profile, day);
          return {
            day,
            kcal: Math.round(v.kcal),
            protein_g: Math.round(v.protein),
            carbs_g: Math.round(v.carbs),
            fat_g: Math.round(v.fat),
            fiber_g: Math.round(v.fiber),
            target_kcal: dayTarget?.kcal ?? null,
          };
        }),
      );
      return {
        ok: true,
        message: `Checked intake for the last ${days} days`,
        data: {
          days,
          target_kcal: targets?.kcal ?? null,
          target_protein_g: targets?.proteinG ?? null,
          per_day: perDay,
        },
      };
    }

    case "search_recipes": {
      let q = supabase
        .from("recipes")
        .select("id, title, cuisine, is_veg, servings, prep_minutes, recipe_nutrition(kcal, protein_g, fiber_g, carbs_g, fat_g)")
        .order("title")
        .limit(40);
      if (action.q) q = q.ilike("title", `%${action.q}%`);
      if (action.veg === "veg") q = q.eq("is_veg", true);
      if (action.veg === "non_veg") q = q.eq("is_veg", false);
      const { data } = await q;
      const results = (data ?? [])
        .map((r) => {
          type Nut = { kcal: number; protein_g: number; fiber_g: number | null; carbs_g: number; fat_g: number };
          const n = firstEmbed(r.recipe_nutrition as unknown as Nut | Nut[] | null);
          if (!n) return null;
          const perServing = { kcal: Number(n.kcal), protein_g: Number(n.protein_g), carbs_g: Number(n.carbs_g), fat_g: Number(n.fat_g), fiber_g: n.fiber_g == null ? null : Number(n.fiber_g) };
          if (action.max_kcal != null && perServing.kcal > action.max_kcal) return null;
          if (action.max_prep != null && r.prep_minutes != null && r.prep_minutes > action.max_prep) return null;
          return {
            recipe_id: r.id,
            title: r.title,
            cuisine: r.cuisine,
            veg: r.is_veg,
            prep_minutes: r.prep_minutes,
            per_serving: perServing,
            tags: healthTags({ kcal: perServing.kcal, proteinG: perServing.protein_g, carbsG: perServing.carbs_g, fatG: perServing.fat_g, fiberG: perServing.fiber_g ?? 0 }),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .slice(0, action.limit ?? 5);
      return {
        ok: true,
        message: `Searched recipes${action.q ? ` for “${action.q}”` : ""}`,
        data: { count: results.length, results },
      };
    }

    case "recipe_detail": {
      const ref = action.recipe_ref;
      const isUuid = /^[0-9a-f-]{36}$/i.test(ref);
      const detailQuery = supabase
        .from("recipes")
        .select("id, title, description, cuisine, servings, prep_minutes, is_veg, steps, notes, recipe_nutrition(kcal, protein_g, carbs_g, fat_g, fiber_g), recipe_items(quantity_g, unit, note, freeform_name, ingredients(name))");
      const { data: r } = await (isUuid ? detailQuery.eq("id", ref) : detailQuery.ilike("title", `%${ref}%`))
        .limit(1)
        .maybeSingle();
      if (!r) return { ok: false, message: `No recipe found for “${ref}”` };
      type DetailNut = { kcal: number; protein_g: number; carbs_g: number; fat_g: number; fiber_g: number | null };
      const n = firstEmbed(r.recipe_nutrition as unknown as DetailNut | DetailNut[] | null);
      const items = (r.recipe_items ?? []) as unknown as {
        quantity_g: number | null;
        unit: string | null;
        note: string | null;
        freeform_name: string | null;
        ingredients: { name: string } | { name: string }[] | null;
      }[];
      return {
        ok: true,
        message: `Looked up “${r.title}”`,
        data: {
          recipe_id: r.id,
          title: r.title,
          description: r.description,
          cuisine: r.cuisine,
          servings: r.servings,
          prep_minutes: r.prep_minutes,
          veg: r.is_veg,
          per_serving: n,
          ingredients: items.map((i) => ({
            name: firstEmbed(i.ingredients)?.name ?? i.freeform_name ?? "?",
            qty: `${Number(i.quantity_g ?? 0)}${i.unit ?? "g"}`,
            note: i.note,
          })),
          steps: r.steps,
          notes: r.notes,
        },
      };
    }

    case "query_pantry": {
      const { data } = await supabase
        .from("pantry_items")
        .select("id, name, quantity, unit, updated_at")
        .eq("household_id", profile.household_id!)
        .order("name");
      return {
        ok: true,
        message: "Checked the pantry",
        data: { items: (data ?? []).map((p) => ({ pantry_item_id: p.id, name: p.name, quantity: Number(p.quantity), unit: p.unit })) },
      };
    }

    case "query_shopping": {
      const { data: list } = await supabase
        .from("shopping_lists")
        .select("week_start, items, status")
        .eq("household_id", profile.household_id!)
        .order("week_start", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (!list) return { ok: true, message: "No shopping list yet", data: { exists: false } };
      const items = (list.items as { name: string; display: string; checked: boolean }[]) ?? [];
      return {
        ok: true,
        message: "Checked the shopping list",
        data: {
          week_start: list.week_start,
          status: list.status,
          items: items.map((i) => ({ name: i.name, need: i.display, checked: i.checked })),
        },
      };
    }

    case "query_weight": {
      if (profile.assistant_privacy_mode) {
        return {
          ok: true,
          message: "Weight details are hidden by privacy mode",
          data: { privacy_mode: true },
        };
      }
      const { data } = await supabase
        .from("weight_logs")
        .select("logged_on, weight_kg")
        .eq("member_id", profile.id)
        .order("logged_on", { ascending: false })
        .limit(90);
      const points = (data ?? []).map((w) => ({ date: w.logged_on, kg: Number(w.weight_kg) }));
      const trend = points.length >= 4 ? weightTrend([...points].reverse()) : null;
      const targetKg = profile.target_weight_kg != null ? Number(profile.target_weight_kg) : null;
      const projection = trend != null && targetKg != null ? projectTargetDate(points, targetKg, trend) : null;
      return {
        ok: true,
        message: "Checked weight progress",
        data: {
          latest_kg: points[0]?.kg ?? null,
          logged_days: points.length,
          target_kg: targetKg,
          trend_kg_per_week: trend != null ? Math.round(trend * 100) / 100 : null,
          progress_pct: targetKg != null ? progressPct(points, targetKg) : null,
          projection: projection === "regressing" ? "trend moving away from target" : projection,
        },
      };
    }

    case "query_family": {
      // Privacy: no invite_code (a join credential) and no message bodies —
      // only titles — may transit to the AI provider.
      const privacyOn = profile.assistant_privacy_mode === true;
      const [membersRes, inviteRes, unreadRes] = await Promise.all([
        supabase
          .from("profiles")
          .select("id, display_name, role, diet_type, allergies, targets_cache")
          .eq("household_id", profile.household_id!),
        supabase.from("households").select("name").eq("id", profile.household_id!).maybeSingle(),
        supabase
          .from("messages")
          .select("title, kind, created_at, profiles(id)")
          .or(`to_member.is.null,to_member.eq.${profile.id}`)
          .is("read_at", null)
          .neq("from_member", profile.id)
          .order("created_at", { ascending: false })
          .limit(10),
      ]);
      const labels = memberLabels(
        (membersRes.data ?? []).map((m) => ({ id: m.id, display_name: m.display_name })),
        profile.id,
      );
      return {
        ok: true,
        message: "Checked the family",
        data: {
          household: inviteRes?.data?.name ?? null,
          members: (membersRes.data ?? []).map((m) => ({
            member: labels.get(m.id) ?? "a member",
            role: m.role,
            diet: m.diet_type,
            ...(privacyOn ? {} : { allergies: m.allergies ?? [] }),
            target_kcal: (m.targets_cache as { targets?: { kcal?: number } } | null)?.targets?.kcal ?? null,
          })),
          unread_messages: (unreadRes.data ?? []).map((m) => ({
            from: labels.get((m.profiles as unknown as { id: string } | null)?.id ?? "") ?? "a member",
            kind: m.kind,
            title: m.title,
          })),
        },
      };
    }

    case "query_usage": {
      const days = action.days ?? 30;
      const since = new Date(Date.now() - days * 86400000).toISOString();
      const { data } = await supabase
        .from("ai_usage_events")
        .select("feature, model, prompt_tokens, completion_tokens, reasoning_tokens, total_tokens, cost_usd, estimated")
        .eq("user_id", profile.id)
        .gte("created_at", since)
        .order("created_at", { ascending: false })
        .limit(2000);
      const rows = data ?? [];
      const totals = rows.reduce(
        (acc, r) => {
          acc.calls += 1;
          acc.prompt += Number(r.prompt_tokens ?? 0);
          acc.completion += Number(r.completion_tokens ?? 0);
          acc.reasoning += Number(r.reasoning_tokens ?? 0);
          acc.cost += r.cost_usd == null ? 0 : Number(r.cost_usd);
          if (r.cost_usd == null) acc.unpriced += 1;
          return acc;
        },
        { calls: 0, prompt: 0, completion: 0, reasoning: 0, cost: 0, unpriced: 0 },
      );
      const byFeature = new Map<string, number>();
      for (const r of rows) byFeature.set(r.feature, (byFeature.get(r.feature) ?? 0) + 1);
      return {
        ok: true,
        message: `Checked AI usage for the last ${days} days`,
        data: {
          days,
          totals: { ...totals, cost_usd: Math.round(totals.cost * 1e6) / 1e6 },
          calls_by_feature: Object.fromEntries(byFeature),
        },
      };
    }

    case "suggest_dishes": {
      const { plannerRecipes, members } = await loadPlanData(profile);
      const labels = memberLabels(
        members.map((m) => ({ id: m.id, display_name: m.name })),
        profile.id,
      );
      const wanted = action.member?.toLowerCase();
      const eater = wanted
        ? members.find((m) => (labels.get(m.id) ?? "").toLowerCase() === wanted)
        : null;
      if (action.member && !eater) {
        return { ok: false, message: `No member with that alias — query_family lists the exact aliases (e.g. "Member-A")` };
      }
      const member: PlannerMember = eater ?? sharedDiet(members);
      const memberAlias = eater ? (labels.get(eater.id) ?? "household member") : "the family";
      const usedTitles = new Set<string>();
      const picks = candidatesFor(plannerRecipes, member, action.slot as SlotKey, usedTitles, 6)
        .filter((c) => action.max_kcal == null || c.recipe.kcal <= action.max_kcal)
        .slice(0, 6);
      return {
        ok: true,
        message: `Picked ${action.slot} ideas for ${memberAlias}`,
        data: {
          for_whom: memberAlias,
          suggestions: picks.map((c) => ({
            recipe_id: c.recipe.id,
            title: c.recipe.title,
            kcal_per_serving: c.recipe.kcal,
            suggested_portion: Math.round(c.portion * 4) / 4,
            kcal_at_portion: Math.round(c.recipe.kcal * c.portion),
            why: c.reason,
          })),
        },
      };
    }

    case "open_page": {
      if (action.page === "recipe") {
        const ref = action.recipe_ref ?? "";
        const isUuid = /^[0-9a-f-]{36}$/i.test(ref);
        const q = supabase.from("recipes").select("id, title");
        const { data: recipe } = await (isUuid ? q.eq("id", ref) : q.ilike("title", `%${ref}%`))
          .limit(1)
          .maybeSingle();
        if (!recipe) return { ok: false, message: `No recipe found for “${ref}”` };
        return {
          ok: true,
          message: `Opened “${recipe.title}”`,
          data: { path: `/recipes/${recipe.id}`, label: recipe.title },
        };
      }
      const PAGES: Record<string, { path: string; label: string }> = {
        today: { path: "/", label: "Today" },
        week: { path: "/week", label: "Week plan" },
        recipes: { path: "/recipes", label: "Recipes" },
        pantry: { path: "/pantry", label: "Pantry" },
        shopping: { path: "/shopping", label: "Shopping list" },
        progress: { path: "/progress", label: "Progress" },
        family: { path: "/family", label: "Family" },
        settings: { path: "/settings", label: "Settings" },
      };
      const hit = PAGES[action.page];
      if (!hit) return { ok: false, message: "That page is not in the app." };
      return { ok: true, message: `Opened ${hit.label}`, data: { path: hit.path, label: hit.label } };
    }

    default:
      return { ok: false, message: "That read action is not available" };
  }
}

// ── Mutation executors (always called after explicit user confirmation) ─────

function slotForNow(): "breakfast" | "lunch" | "snack" | "dinner" {
  const hour = istHour();
  return hour < 11 ? "breakfast" : hour < 16 ? "lunch" : hour < 19 ? "snack" : "dinner";
}

type ServerClient = Awaited<ReturnType<typeof createClient>>;

/**
 * Recalculates targets after a profile weight/goal/activity change. Returns
 * an error string (for the chat thread) or null. Keeps every path that moves
 * these fields consistent with logWeight's behaviour.
 */
async function recalcTargets(
  supabase: ServerClient,
  profile: Profile,
  opts: { weightKg?: number; goal?: Goal; activityLevel?: ActivityLevel; force?: boolean } = {},
): Promise<string | null> {
  const kg = opts.weightKg ?? Number(profile.weight_kg ?? 0);
  if (!opts.force && kg <= 0) return null;
  if (!profile.sex || !profile.height_cm || kg <= 0) return null;

  const { targets, breakdown } = calculateTargets({
    sex: profile.sex,
    age: profile.date_of_birth ? ageFromDob(profile.date_of_birth) : 30,
    heightCm: Number(profile.height_cm),
    weightKg: kg,
    activityLevel: opts.activityLevel ?? profile.activity_level ?? "moderate",
    goal: opts.goal ?? profile.goal ?? "maintenance",
  });
  const patch: Record<string, unknown> = {
    targets_cache: { targets, breakdown },
    targets_version: profile.targets_version + 1,
  };
  if (opts.weightKg != null) patch.weight_kg = kg;
  const { error } = await supabase.from("profiles").update(patch).eq("id", profile.id);
  return error ? safeDbError(error, "Could not update nutrition targets", "assistant.recalcTargets") : null;
}

export async function executeMutationAction(
  action: AssistantAction,
  profile: Profile,
  provider: ResolvedProvider | null,
): Promise<ToolOutcome> {
  const supabase = await createClient();

  switch (action.action) {
    case "log_meal": {
      if (!provider) return { ok: false, message: "No AI provider configured — add one in Settings → AI Providers first." };
      let items: MealParseItem[];
      try {
        const parsed = await chatJson(
          provider,
          mealParseSchema,
          [
            { role: "system", content: MEAL_PARSE_SYSTEM },
            { role: "user", content: action.text },
          ],
          // Reasoning models burn part of the budget before writing JSON, so
          // this needs generous headroom — 900 produced empty completions.
          { maxTokens: 2500, temperature: 0.2, feature: "assistant" },
        );
        items = parsed.items;
      } catch (e) {
        return { ok: false, message: e instanceof ProviderError ? e.message : "Could not parse that meal — try rephrasing." };
      }
      const totalKcal = items.reduce((s, i) => s + i.kcal, 0);
      if (totalKcal > 8000) return { ok: false, message: "That adds up to over 8,000 kcal — double-check and try again." };

      const hour = istHour();
      const slot = action.slot ?? (hour < 11 ? "breakfast" : hour < 16 ? "lunch" : hour < 19 ? "snack" : "dinner");
      const date = action.date ?? istDateISO();
      await supabase.from("intake_logs").insert(
        items.map((i) => ({
          member_id: profile.id,
          logged_on: date,
          slot,
          description: intakeDescription(i),
          kcal: i.kcal,
          protein_g: i.proteinG,
          carbs_g: i.carbsG,
          fat_g: i.fatG,
          fiber_g: i.fiberG ?? null,
          source: "ai_chat",
        })),
      );
      const when = date === istDateISO() ? "" : ` on ${date}`;
      return { ok: true, message: `Logged ${items.length} item${items.length > 1 ? "s" : ""} (~${Math.round(totalKcal)} kcal) to ${slot}${when}.` };
    }

    case "log_meal_items": {
      const totalKcal = action.items.reduce((sum, item) => sum + item.kcal, 0);
      if (totalKcal > 8000) {
        return { ok: false, message: "That photo adds up to over 8,000 kcal — check the items and try a clearer photo." };
      }
      const date = action.date ?? istDateISO();
      const slot = action.slot ?? slotForNow();
      const { error } = await supabase.from("intake_logs").insert(
        action.items.map((item) => ({
          member_id: profile.id,
          logged_on: date,
          slot,
          description:
            item.grams != null
              ? `${item.description} (${Math.round(item.grams)} g)`
              : item.description,
          kcal: item.kcal,
          protein_g: item.protein_g,
          carbs_g: item.carbs_g,
          fat_g: item.fat_g,
          fiber_g: item.fiber_g ?? null,
          source: "ai_chat",
        })),
      );
      if (error) return { ok: false, message: safeDbError(error, "Could not log meal photo items", "assistant.log_photo_meal") };
      const when = date === istDateISO() ? "" : ` on ${date}`;
      return {
        ok: true,
        message: `Logged ${action.items.length} item${action.items.length === 1 ? "" : "s"} from the photo (~${Math.round(totalKcal)} kcal) to ${slot}${when}.`,
      };
    }

    case "log_weight": {
      const kg = Math.round(action.weight_kg * 10) / 10;
      const today = istDateISO();
      const { error } = await supabase
        .from("weight_logs")
        .upsert({ member_id: profile.id, logged_on: today, weight_kg: kg, source: "manual" }, { onConflict: "member_id,logged_on" });
      if (error) return { ok: false, message: safeDbError(error, "Could not save weight log", "assistant.log_weight") };

      if (Number(profile.weight_kg) !== kg) {
        const { targets, breakdown } = calculateTargets({
          sex: profile.sex!,
          age: profile.date_of_birth ? ageFromDob(profile.date_of_birth) : 30,
          heightCm: Number(profile.height_cm ?? 170),
          weightKg: kg,
          activityLevel: profile.activity_level ?? "moderate",
          goal: profile.goal ?? "maintenance",
        });
        await supabase
          .from("profiles")
          .update({ weight_kg: kg, targets_cache: { targets, breakdown }, targets_version: profile.targets_version + 1 })
          .eq("id", profile.id);
      }
      return { ok: true, message: `Logged ${kg} kg for today${Number(profile.weight_kg) !== kg ? " — targets recalculated." : "."}` };
    }

    case "add_recipe": {
      const result = await importDraftRecipe({ ...action.draft, source_url: null });
      if ("error" in result) return { ok: false, message: result.error };
      return { ok: true, message: `Recipe “${action.draft.title}” saved with computed nutrition.` };
    }

    case "generate_week": {
      const weekStart = mondayOf(action.week_start ?? istDateISO());
      const { plannerRecipes, members } = await loadPlanData(profile);
      const entries = generateWeek({ recipes: plannerRecipes, members, weekStart });
      const { data: plan } = await supabase
        .from("weekly_plans")
        .upsert({ household_id: profile.household_id!, week_start: weekStart, status: "active" }, { onConflict: "household_id,week_start" })
        .select("id")
        .single();
      if (!plan) return { ok: false, message: "Could not save the plan." };
      await supabase.from("plan_entries").delete().eq("plan_id", plan.id);
      if (entries.length > 0) {
        await supabase.from("plan_entries").insert(
          entries.map((e) => ({
            plan_id: plan.id,
            entry_date: e.date,
            slot: e.slot,
            recipe_id: e.recipeId,
            member_id: e.memberId,
            servings_base: e.servingsBase,
            member_portions: e.memberPortions,
            status: "planned",
          })),
        );
      }
      return { ok: true, message: `Week of ${weekStart} regenerated with ${entries.length} planned meals.` };
    }

    case "swap_dish": {
      const { data: recipeRow } = await supabase
        .from("recipes")
        .select("id, title, is_veg, servings, prep_minutes, recipe_nutrition(kcal, protein_g, fiber_g), recipe_items(freeform_name, ingredients(name))")
        .eq("id", action.new_recipe_id)
        .maybeSingle();
      const rawNut = recipeRow?.recipe_nutrition as unknown;
      const nut = (Array.isArray(rawNut) ? rawNut[0] : rawNut) as { kcal: number; protein_g: number; fiber_g: number | null } | null;
      if (!recipeRow || !nut) return { ok: false, message: "That replacement recipe was not found (or has no nutrition)." };

      const items = (recipeRow.recipe_items ?? []) as unknown as {
        freeform_name: string | null;
        ingredients: { name: string } | { name: string }[] | null;
      }[];
      const candidate: PlannerRecipe = {
        id: recipeRow.id,
        title: recipeRow.title,
        isVeg: recipeRow.is_veg,
        servings: recipeRow.servings,
        prepMinutes: recipeRow.prep_minutes,
        kcal: Number(nut.kcal),
        proteinG: Number(nut.protein_g),
        fiberG: nut.fiber_g == null ? 0 : Number(nut.fiber_g),
        ingredientNames: ingredientNamesFromItems(
          items.map((i) => ({
            ingredientName: Array.isArray(i.ingredients)
              ? i.ingredients[0]?.name
              : i.ingredients?.name,
            freeformName: i.freeform_name,
          })),
        ),
        ingredientIds: [],
      };

      const { data: entry } = await supabase
        .from("plan_entries")
        .select("member_id, slot, entry_date")
        .eq("id", action.entry_id)
        .maybeSingle();
      if (!entry) return { ok: false, message: "That planned meal was not found." };

      const { data: memberRows } = await supabase
        .from("profiles")
        .select("id, display_name, diet_type, allergies, targets_cache, role")
        .eq("household_id", profile.household_id!)
        .neq("role", "staff");
      const allMembers: PlannerMember[] = (memberRows ?? [])
        .filter((m) => m.targets_cache)
        .map((m) => ({ id: m.id, name: m.display_name, diet: m.diet_type, allergies: m.allergies ?? [], targets: m.targets_cache!.targets }));
      if (allMembers.length === 0) return { ok: false, message: "No plan members found." };

      const slot = entry.slot as SlotKey;
      const eater = entry.member_id ? allMembers.find((m) => m.id === entry.member_id) : sharedDiet(allMembers);
      if (!eater) return { ok: false, message: "Could not determine who eats that meal." };
      const eaterAlias = targetMemberAlias(
        (memberRows ?? []).map((m) => ({ id: m.id, display_name: m.display_name })),
        profile.id,
        entry.member_id,
      );
      if (!isRecipeSafeFor(candidate, eater)) {
        return { ok: false, message: `“${candidate.title}” is not safe for ${eaterAlias} (diet/allergy rules) — pick another dish.` };
      }

      const targets = entry.member_id ? allMembers.filter((m) => m.id === entry.member_id) : allMembers;
      const memberPortions: Record<string, number> = {};
      let totalPortions = 0;
      for (const member of targets) {
        const portion = portionFor(candidate, member, slot);
        memberPortions[member.id] = portion;
        totalPortions += portion;
      }
      if (totalPortions <= 0) return { ok: false, message: "Could not compute portions for that dish." };

      await supabase
        .from("plan_entries")
        .update({ recipe_id: action.new_recipe_id, servings_base: Math.round(totalPortions * 100) / 100, member_portions: memberPortions })
        .eq("id", action.entry_id);
      return { ok: true, message: `Swapped the ${slot} dish to “${candidate.title}” — portions re-scaled for ${eaterAlias}.` };
    }

    case "mark_eaten": {
      const { data: entry } = await supabase
        .from("plan_entries")
        .select("entry_date, slot, recipe_id, member_id, servings_base, member_portions")
        .eq("id", action.entry_id)
        .maybeSingle();
      if (!entry) return { ok: false, message: "That planned meal was not found." };
      await supabase.from("plan_entries").update({ status: "eaten" }).eq("id", action.entry_id);
      const { data: nut } = await supabase
        .from("recipe_nutrition")
        .select("kcal, protein_g, carbs_g, fat_g, fiber_g")
        .eq("recipe_id", entry.recipe_id)
        .maybeSingle();
      if (nut && (entry.member_id === null || entry.member_id === profile.id)) {
        const portions = (entry.member_portions ?? {}) as Record<string, number>;
        const factor = portions[profile.id] ?? (entry.member_id === profile.id ? Number(entry.servings_base) : 1);
        await supabase.from("intake_logs").insert({
          member_id: profile.id,
          logged_on: entry.entry_date,
          slot: entry.slot,
          recipe_id: entry.recipe_id,
          description: "from plan",
          kcal: Number(nut.kcal) * factor,
          protein_g: Number(nut.protein_g) * factor,
          carbs_g: Number(nut.carbs_g) * factor,
          fat_g: Number(nut.fat_g) * factor,
          fiber_g: nut.fiber_g == null ? null : Number(nut.fiber_g) * factor,
          source: "plan",
        });
      }
      return { ok: true, message: "Marked as eaten — intake updated." };
    }

    case "remove_plan_entry": {
      const { error } = await supabase.from("plan_entries").delete().eq("id", action.entry_id);
      if (error) return { ok: false, message: safeDbError(error, "Could not remove planned meal", "assistant.remove_plan_entry") };
      return { ok: true, message: "Removed that planned meal." };
    }

    case "add_pantry_item": {
      const { error } = await supabase.from("pantry_items").insert({
        household_id: profile.household_id!,
        name: action.name.toLowerCase(),
        quantity: action.quantity,
        unit: action.unit,
      });
      if (error) return { ok: false, message: safeDbError(error, "Could not add pantry item", "assistant.add_pantry_item") };
      return { ok: true, message: `Added ${action.name} (${action.quantity} ${action.unit}) to the pantry.` };
    }

    case "remove_pantry_item": {
      const { error } = await supabase
        .from("pantry_items")
        .delete()
        .eq("id", action.pantry_item_id)
        .eq("household_id", profile.household_id!);
      if (error) return { ok: false, message: safeDbError(error, "Could not remove pantry item", "assistant.remove_pantry_item") };
      return { ok: true, message: "Removed that pantry item." };
    }

    case "build_shopping_list": {
      const weekStart = mondayOf(action.week_start ?? istDateISO());
      const { data: plan } = await supabase
        .from("weekly_plans")
        .select("id")
        .eq("household_id", profile.household_id!)
        .eq("week_start", weekStart)
        .maybeSingle();
      if (!plan) return { ok: false, message: `No plan exists for the week of ${weekStart} — generate one first.` };
      const { data: entries } = await supabase
        .from("plan_entries")
        .select("entry_date, slot, member_id, recipe_id, servings_base, member_portions")
        .eq("plan_id", plan.id);
      if (!entries || entries.length === 0) return { ok: false, message: "That week's plan is empty." };
      const { itemsByRecipe } = await loadPlanData(profile);
      const agg = aggregateIngredients(
        entries.map((e) => ({
          date: e.entry_date,
          slot: e.slot as SlotKey,
          memberId: e.member_id,
          recipeId: e.recipe_id,
          servingsBase: Number(e.servings_base),
          memberPortions: (e.member_portions ?? {}) as Record<string, number>,
        })),
        itemsByRecipe,
      );
      const pantry = await loadPantry(profile);
      const items = buildShoppingList(agg, pantry);
      await supabase
        .from("shopping_lists")
        .upsert({ household_id: profile.household_id!, week_start: weekStart, items, status: "open" }, { onConflict: "household_id,week_start" });
      return { ok: true, message: `Shopping list built — ${items.length} items for the week of ${weekStart}.` };
    }

    case "toggle_shopping_item": {
      const weekStart = mondayOf(istDateISO());
      const { data: list } = await supabase
        .from("shopping_lists")
        .select("id, items")
        .eq("household_id", profile.household_id!)
        .eq("week_start", weekStart)
        .maybeSingle();
      if (!list) return { ok: false, message: "No shopping list for this week yet." };
      const items = (list.items as { name: string; display: string; checked: boolean }[]) ?? [];
      const needle = action.item_name.toLowerCase();
      const item = items.find((i) => i.name.toLowerCase().includes(needle)) ?? items.find((i) => i.display.toLowerCase().includes(needle));
      if (!item) return { ok: false, message: `No list item matches “${action.item_name}”.` };
      item.checked = !item.checked;
      await supabase.from("shopping_lists").update({ items }).eq("id", list.id);
      return { ok: true, message: `${item.checked ? "Checked off" : "Unchecked"} “${item.display}”.` };
    }

    case "send_family_message": {
      let toMemberId: string | null = null;
      let toLabel = "the whole family";
      if (action.to_member) {
        const { data: householdMembers } = await supabase
          .from("profiles")
          .select("id, display_name")
          .eq("household_id", profile.household_id!);
        const labels = memberLabels(householdMembers ?? [], profile.id);
        const wanted = action.to_member.toLowerCase();
        const hit = [...labels.entries()].find(([, label]) => label.toLowerCase() === wanted);
        if (!hit) {
          return { ok: false, message: `No member with that alias — query_family lists the exact aliases (e.g. "Member-A")` };
        }
        toMemberId = hit[0];
        toLabel = labels.get(toMemberId) ?? "the member";
      }
      const { error } = await supabase.from("messages").insert({
        household_id: profile.household_id!,
        from_member: profile.id,
        to_member: toMemberId,
        kind: action.kind,
        title: action.title,
        body: action.body,
      });
      if (error) return { ok: false, message: safeDbError(error, "Could not send message", "assistant.send_message") };
      return { ok: true, message: `${action.kind === "instruction" ? "Instruction" : "Suggestion"} sent to ${toLabel}.` };
    }

    case "set_weigh_in_reminder": {
      const { error } = await supabase
        .from("profiles")
        .update({
          ...(action.time_hhmm ? { weigh_in_time: action.time_hhmm } : {}),
          ...(action.target_weight_kg != null ? { target_weight_kg: action.target_weight_kg } : {}),
        })
        .eq("id", profile.id);
      if (error) return { ok: false, message: safeDbError(error, "Could not update reminder goal", "assistant.set_weigh_in_reminder") };
      return { ok: true, message: "Weigh-in goal updated." };
    }

    case "tag_recipe_media": {
      const { data: recipe } = await supabase.from("recipes").select("id, title").eq("id", action.recipe_id).maybeSingle();
      if (!recipe) return { ok: false, message: "That recipe was not found." };
      const { error } = await insertRecipeMedia(
        supabase,
        [
          {
            recipe_id: action.recipe_id,
            kind: action.kind,
            url: action.url,
            label: action.label ?? null,
          },
        ],
        profile.household_id,
      );
      if (error) return { ok: false, message: safeDbError(error, "Could not save media link", "assistant.tag_recipe_media") };
      return { ok: true, message: `Tagged a ${action.kind} on “${recipe.title}”.` };
    }

    case "add_intake_item": {
      const date = action.date ?? istDateISO();
      const slot = action.slot ?? slotForNow();
      const { error } = await supabase.from("intake_logs").insert({
        member_id: profile.id,
        logged_on: date,
        slot,
        description: action.description,
        kcal: action.kcal,
        protein_g: action.protein_g ?? 0,
        carbs_g: action.carbs_g ?? 0,
        fat_g: action.fat_g ?? 0,
        fiber_g: action.fiber_g ?? null,
        source: "manual",
      });
      if (error) return { ok: false, message: safeDbError(error, "Could not log food item", "assistant.add_intake_item") };
      return { ok: true, message: `Logged ${action.description} (${Math.round(action.kcal)} kcal) to ${slot} on ${date}.` };
    }

    case "update_intake_item": {
      const { data: existing } = await supabase
        .from("intake_logs")
        .select("id, description")
        .eq("id", action.item_id)
        .eq("member_id", profile.id)
        .maybeSingle();
      if (!existing) return { ok: false, message: "That logged item was not found (it may already be deleted)." };

      const patch: Record<string, unknown> = {};
      if (action.description != null) patch.description = action.description;
      if (action.kcal != null) patch.kcal = action.kcal;
      if (action.protein_g != null) patch.protein_g = action.protein_g;
      if (action.carbs_g != null) patch.carbs_g = action.carbs_g;
      if (action.fat_g != null) patch.fat_g = action.fat_g;
      if (action.fiber_g != null) patch.fiber_g = action.fiber_g;
      if (action.slot != null) patch.slot = action.slot;
      if (action.date != null) patch.logged_on = action.date;

      const { error } = await supabase
        .from("intake_logs")
        .update(patch)
        .eq("id", action.item_id)
        .eq("member_id", profile.id);
      if (error) return { ok: false, message: safeDbError(error, "Could not update logged item", "assistant.update_intake_item") };
      return { ok: true, message: `Updated “${action.description ?? existing.description ?? "the item"}”.` };
    }

    case "delete_intake_item": {
      const { data: item } = await supabase
        .from("intake_logs")
        .select("id, description, kcal")
        .eq("id", action.item_id)
        .eq("member_id", profile.id)
        .maybeSingle();
      if (!item) return { ok: false, message: "That logged item was not found (it may already be deleted)." };
      const { error } = await supabase
        .from("intake_logs")
        .delete()
        .eq("id", action.item_id)
        .eq("member_id", profile.id);
      if (error) return { ok: false, message: safeDbError(error, "Could not delete logged item", "assistant.delete_intake_item") };
      return { ok: true, message: `Deleted “${item.description ?? "item"}” (${Math.round(Number(item.kcal))} kcal).` };
    }

    case "reset_intake_day": {
      const date = action.date ?? istDateISO();
      let selectQuery = supabase
        .from("intake_logs")
        .select("id")
        .eq("member_id", profile.id)
        .eq("logged_on", date);
      if (action.slot) selectQuery = selectQuery.eq("slot", action.slot);
      const { data: rows, error: readError } = await selectQuery;
      if (readError) return { ok: false, message: safeDbError(readError, "Could not load intake items", "assistant.reset_intake_day.read") };
      if (!rows || rows.length === 0) {
        return { ok: true, message: `Nothing was logged on ${date}${action.slot ? ` (${action.slot})` : ""}.` };
      }
      const { error } = await supabase
        .from("intake_logs")
        .delete()
        .in("id", rows.map((r) => r.id))
        .eq("member_id", profile.id);
      if (error) return { ok: false, message: safeDbError(error, "Could not clear day items", "assistant.reset_intake_day.delete") };
      return {
        ok: true,
        message: `Cleared ${rows.length} item${rows.length === 1 ? "" : "s"} from ${date}${action.slot ? ` (${action.slot})` : ""}.`,
      };
    }

    case "delete_weight_log": {
      const date = action.date ?? istDateISO();
      const { data: existing } = await supabase
        .from("weight_logs")
        .select("id, weight_kg")
        .eq("member_id", profile.id)
        .eq("logged_on", date)
        .maybeSingle();
      if (!existing) return { ok: false, message: `No weigh-in was logged on ${date}.` };

      const { error } = await supabase
        .from("weight_logs")
        .delete()
        .eq("id", existing.id)
        .eq("member_id", profile.id);
      if (error) return { ok: false, message: safeDbError(error, "Could not delete weigh-in", "assistant.delete_weight_log") };
      const { data: latest } = await supabase
        .from("weight_logs")
        .select("weight_kg")
        .eq("member_id", profile.id)
        .order("logged_on", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latest && Number(latest.weight_kg) !== Number(profile.weight_kg)) {
        const syncError = await recalcTargets(supabase, profile, { weightKg: Number(latest.weight_kg) });
        if (syncError) return { ok: false, message: `Weigh-in deleted, but targets could not resync: ${syncError}` };
      }
      return { ok: true, message: `Deleted the ${date} weigh-in (${Number(existing.weight_kg)} kg).` };
    }

    case "delete_recipe": {
      const { data: recipe } = await supabase
        .from("recipes")
        .select("id, title, owner_id")
        .eq("id", action.recipe_id)
        .maybeSingle();
      if (!recipe) return { ok: false, message: "That recipe was not found." };
      if (recipe.owner_id !== profile.id) {
        return { ok: false, message: `Only the member who created “${recipe.title}” can delete it.` };
      }
      const { error } = await supabase
        .from("recipes")
        .delete()
        .eq("id", recipe.id)
        .eq("owner_id", profile.id);
      if (error) return { ok: false, message: safeDbError(error, "Could not delete recipe", "assistant.delete_recipe") };
      return { ok: true, message: `Deleted “${recipe.title}”.` };
    }

    case "untag_recipe_media": {
      const { data: media } = await supabase
        .from("recipe_media")
        .select("id, kind, url")
        .eq("id", action.media_id)
        .maybeSingle();
      if (!media) return { ok: false, message: "That saved link was not found." };
      const { error } = await deleteRecipeMedia(supabase, { id: action.media_id }, profile.household_id);
      if (error) return { ok: false, message: safeDbError(error, "Could not remove saved link", "assistant.untag_recipe_media") };
      return { ok: true, message: `Removed that saved ${media.kind}.` };
    }

    case "add_shopping_item": {
      const weekStart = mondayOf(istDateISO());
      const name = action.item_name.toLowerCase();
      const display = action.quantity ?? "1 unit";
      const { data: list } = await supabase
        .from("shopping_lists")
        .select("id, items")
        .eq("household_id", profile.household_id!)
        .eq("week_start", weekStart)
        .maybeSingle();
      const items = ((list?.items as { name: string; display: string; checked: boolean }[] | null) ?? []).slice();
      if (items.some((i) => i.name.toLowerCase() === name)) {
        return { ok: true, message: `“${action.item_name}” is already on the shopping list.` };
      }
      items.push({ name, display, checked: false });
      if (list) {
        const { error } = await supabase
          .from("shopping_lists")
          .update({ items })
          .eq("id", list.id)
          .eq("household_id", profile.household_id!);
        if (error) return { ok: false, message: safeDbError(error, "Could not update shopping list", "assistant.add_shopping_item") };
      } else {
        const { error } = await supabase.from("shopping_lists").insert({
          household_id: profile.household_id!,
          week_start: weekStart,
          items,
          status: "open",
        });
        if (error) return { ok: false, message: safeDbError(error, "Could not create shopping list", "assistant.add_shopping_item.create") };
      }
      return { ok: true, message: `Added “${action.item_name}” (${display}) to the shopping list.` };
    }

    case "remove_shopping_item": {
      const weekStart = mondayOf(istDateISO());
      const { data: list } = await supabase
        .from("shopping_lists")
        .select("id, items")
        .eq("household_id", profile.household_id!)
        .eq("week_start", weekStart)
        .maybeSingle();
      if (!list) return { ok: false, message: "No shopping list for this week yet." };
      const items = ((list.items as { name: string; display: string; checked: boolean }[] | null) ?? []).slice();
      const needle = action.item_name.toLowerCase();
      const index = items.findIndex(
        (i) => i.name.toLowerCase().includes(needle) || i.display.toLowerCase().includes(needle),
      );
      if (index === -1) return { ok: false, message: `No list item matches “${action.item_name}”.` };
      const [removed] = items.splice(index, 1);
      const { error } = await supabase
        .from("shopping_lists")
        .update({ items })
        .eq("id", list.id)
        .eq("household_id", profile.household_id!);
      if (error) return { ok: false, message: safeDbError(error, "Could not update shopping list", "assistant.remove_shopping_item") };
      return { ok: true, message: `Removed “${removed.display === "1 unit" ? removed.name : `${removed.name} (${removed.display})`}” from the list.` };
    }

    case "set_pantry_quantity": {
      const { data: item } = await supabase
        .from("pantry_items")
        .select("id, name, unit")
        .eq("id", action.pantry_item_id)
        .eq("household_id", profile.household_id!)
        .maybeSingle();
      if (!item) return { ok: false, message: "That pantry item was not found." };
      const { error } = await supabase
        .from("pantry_items")
        .update({ quantity: action.quantity, updated_at: new Date().toISOString() })
        .eq("id", item.id)
        .eq("household_id", profile.household_id!);
      if (error) return { ok: false, message: safeDbError(error, "Could not update pantry item", "assistant.set_pantry_quantity") };
      return { ok: true, message: `Set ${item.name} to ${action.quantity} ${item.unit}.` };
    }

    case "update_profile_prefs": {
      const patch: Record<string, unknown> = {};
      if (action.goal != null) patch.goal = action.goal;
      if (action.diet_type != null) patch.diet_type = action.diet_type;
      if (action.activity_level != null) patch.activity_level = action.activity_level;
      if (action.budget_daily != null) patch.budget_daily = action.budget_daily;
      if (action.target_weight_kg != null) patch.target_weight_kg = action.target_weight_kg;
      if (action.weigh_in_time != null) patch.weigh_in_time = action.weigh_in_time;

      const { error } = await supabase.from("profiles").update(patch).eq("id", profile.id);
      if (error) return { ok: false, message: safeDbError(error, "Could not update preferences", "assistant.update_profile_prefs") };
      const recalculated = action.goal != null || action.activity_level != null;
      if (recalculated) {
        const recalcError = await recalcTargets(supabase, profile, {
          goal: action.goal,
          activityLevel: action.activity_level,
          force: true,
        });
        if (recalcError) return { ok: false, message: `Preferences saved, but targets could not recalculate: ${recalcError}` };
      }
      return {
        ok: true,
        message: `Preferences updated${recalculated ? " — daily targets recalculated" : ""}.`,
      };
    }

    default:
      return { ok: false, message: "That action is not available." };
  }
}
