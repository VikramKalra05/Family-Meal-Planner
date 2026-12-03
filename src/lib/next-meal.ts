import type { MealSlot } from "@/lib/db-types";
import { istDateISO, istMinutes, shiftDiaryDate } from "@/lib/date";

const SLOTS: MealSlot[] = ["breakfast", "lunch", "snack", "dinner"];

/** The subset of a plan entry needed to choose and price the next meal. */
export interface NextMealPlanEntry {
  id: string;
  entryDate: string;
  slot: MealSlot;
  memberId: string | null;
  status: string;
  recipeId: string;
  title: string;
  /** Per-serving kcal; null when the recipe has no nutrition row. */
  kcalPerServing: number | null;
  servingsBase: number;
  memberPortions: Record<string, number> | null;
}

export interface NextMealDetails {
  id: string;
  date: string;
  slot: MealSlot;
  recipeId: string;
  title: string;
  shared: boolean;
  portion: number;
  kcal: number | null;
}

export type NextMealSelection =
  | { kind: "meal"; currentSlot: MealSlot; meal: NextMealDetails; late?: boolean }
  | { kind: "empty"; currentSlot: MealSlot; later: NextMealDetails | null }
  | { kind: "done"; currentSlot: MealSlot | null; tomorrowBreakfast: NextMealDetails | null };

/** Stable key for "this member already logged this slot on this day". */
export function mealSlotKey(date: string, slot: MealSlot): string {
  return `${date}:${slot}`;
}

/** Current IST meal window. Null after dinner ends at 22:30. */
export function slotForNow(now: Date): MealSlot | null {
  const minutes = istMinutes(now);
  if (minutes < 10 * 60 + 30) return "breakfast";
  if (minutes < 15 * 60 + 30) return "lunch";
  if (minutes < 18 * 60 + 30) return "snack";
  if (minutes < 22 * 60 + 30) return "dinner";
  return null;
}

/**
 * Shared with Today's plan list and the next-meal card: shared dishes use the
 * caller's multiplier; personal dishes use their own servings_base portion.
 */
export function portionForEntry(
  entry: Pick<NextMealPlanEntry, "memberId" | "servingsBase" | "memberPortions">,
  memberId: string,
): number {
  return entry.memberId === null
    ? entry.memberPortions?.[memberId] ?? 1
    : Number(entry.servingsBase);
}

export function mealDetailsFor(entry: NextMealPlanEntry, memberId: string): NextMealDetails {
  const portion = portionForEntry(entry, memberId);
  return {
    id: entry.id,
    date: entry.entryDate,
    slot: entry.slot,
    recipeId: entry.recipeId,
    title: entry.title,
    shared: entry.memberId === null,
    portion,
    kcal: entry.kcalPerServing == null ? null : Math.round(Number(entry.kcalPerServing) * portion),
  };
}

function entriesFor(
  entries: NextMealPlanEntry[],
  date: string,
  slot: MealSlot,
  memberId: string,
): NextMealPlanEntry[] {
  return entries.filter(
    (entry) =>
      entry.entryDate === date &&
      entry.slot === slot &&
      (entry.memberId === memberId || entry.memberId === null),
  );
}

function activeEntryFor(
  entries: NextMealPlanEntry[],
  date: string,
  slot: MealSlot,
  memberId: string,
  loggedSlotKeys: ReadonlySet<string>,
): NextMealPlanEntry | null {
  // The member's own intake log is the source of truth for "already eaten".
  // `plan_entries.status` is household-wide, so one member tapping "I ate this"
  // on a shared dinner must not hide it from everyone else's card.
  if (loggedSlotKeys.has(mealSlotKey(date, slot))) return null;
  const actionable = entriesFor(entries, date, slot, memberId).filter((entry) => {
    if (entry.status === "skipped") return false;
    // A personal entry's eaten status is the owner's own signal.
    if (entry.status === "eaten" && entry.memberId === memberId) return false;
    return true;
  });
  return actionable.find((entry) => entry.memberId === memberId) ??
    actionable.find((entry) => entry.memberId === null) ??
    null;
}

function nextActiveAfter(
  entries: NextMealPlanEntry[],
  date: string,
  slot: MealSlot,
  memberId: string,
  loggedSlotKeys: ReadonlySet<string>,
): NextMealPlanEntry | null {
  const start = SLOTS.indexOf(slot) + 1;
  for (const laterSlot of SLOTS.slice(start)) {
    const entry = activeEntryFor(entries, date, laterSlot, memberId, loggedSlotKeys);
    if (entry) return entry;
  }
  return null;
}

/**
 * Chooses the caller's next actionable meal using only server-injected time.
 * A logged/skipped current slot advances; a genuinely unplanned current slot
 * stays an honest empty state and merely previews the next planned meal.
 * `loggedSlotKeys` carries this member's own intake slots (see `mealSlotKey`).
 */
export function selectNextMeal(
  entries: NextMealPlanEntry[],
  memberId: string,
  now: Date,
  loggedSlotKeys: ReadonlySet<string> = new Set(),
): NextMealSelection {
  const today = istDateISO(now);
  const tomorrow = shiftDiaryDate(today, 1);
  const tomorrowEntry = activeEntryFor(entries, tomorrow, "breakfast", memberId, loggedSlotKeys);
  const tomorrowBreakfast = tomorrowEntry ? mealDetailsFor(tomorrowEntry, memberId) : null;
  const currentSlot = slotForNow(now);

  if (!currentSlot) {
    // After 22:30, don't claim the day is done while dinner is still uneaten.
    const lateDinner = activeEntryFor(entries, today, "dinner", memberId, loggedSlotKeys);
    if (lateDinner) {
      return { kind: "meal", currentSlot: "dinner", meal: mealDetailsFor(lateDinner, memberId), late: true };
    }
    return { kind: "done", currentSlot, tomorrowBreakfast };
  }

  const current = activeEntryFor(entries, today, currentSlot, memberId, loggedSlotKeys);
  if (current) {
    return { kind: "meal", currentSlot, meal: mealDetailsFor(current, memberId) };
  }

  // If anything exists in this slot but is no longer actionable, it was
  // eaten/skipped/logged. Advance rather than presenting it as something to log again.
  if (entriesFor(entries, today, currentSlot, memberId).length > 0) {
    const next = nextActiveAfter(entries, today, currentSlot, memberId, loggedSlotKeys);
    if (next) return { kind: "meal", currentSlot, meal: mealDetailsFor(next, memberId) };
    return { kind: "done", currentSlot, tomorrowBreakfast };
  }

  const laterEntry = nextActiveAfter(entries, today, currentSlot, memberId, loggedSlotKeys);
  return {
    kind: "empty",
    currentSlot,
    later: laterEntry ? mealDetailsFor(laterEntry, memberId) : null,
  };
}
