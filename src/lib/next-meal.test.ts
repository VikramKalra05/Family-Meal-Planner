import { describe, expect, it } from "vitest";
import {
  mealDetailsFor,
  mealSlotKey,
  portionForEntry,
  selectNextMeal,
  slotForNow,
  type NextMealPlanEntry,
} from "@/lib/next-meal";

const TODAY = "2026-12-03";
const TOMORROW = "2026-12-04";
const atIst = (time: string) => new Date(`${TODAY}T${time}:00+05:30`);

const entry = (id: string, opts: Partial<NextMealPlanEntry> = {}): NextMealPlanEntry => ({
  id,
  entryDate: TODAY,
  slot: "breakfast",
  memberId: "me",
  status: "planned",
  recipeId: `recipe-${id}`,
  title: `Meal ${id}`,
  kcalPerServing: 400,
  servingsBase: 1,
  memberPortions: { me: 1 },
  ...opts,
});

describe("slotForNow", () => {
  it("uses the exact IST slot boundaries", () => {
    expect(slotForNow(atIst("10:29"))).toBe("breakfast");
    expect(slotForNow(atIst("10:30"))).toBe("lunch");
    expect(slotForNow(atIst("15:29"))).toBe("lunch");
    expect(slotForNow(atIst("15:30"))).toBe("snack");
    expect(slotForNow(atIst("18:29"))).toBe("snack");
    expect(slotForNow(atIst("18:30"))).toBe("dinner");
    expect(slotForNow(atIst("22:29"))).toBe("dinner");
    expect(slotForNow(atIst("22:30"))).toBeNull();
  });
});

describe("selectNextMeal", () => {
  it("prefers the caller's personal entry over a shared entry", () => {
    const result = selectNextMeal(
      [
        entry("shared", { memberId: null, title: "Shared breakfast" }),
        entry("personal", { title: "My breakfast" }),
      ],
      "me",
      atIst("08:00"),
    );
    expect(result).toMatchObject({ kind: "meal", meal: { id: "personal", title: "My breakfast" } });
  });

  it("skips eaten and skipped entries and advances to the next planned slot", () => {
    const result = selectNextMeal(
      [
        entry("eaten", { status: "eaten" }),
        entry("skipped", { slot: "lunch", status: "skipped" }),
        entry("next", { slot: "snack" }),
      ],
      "me",
      atIst("08:00"),
    );
    expect(result).toMatchObject({ kind: "meal", currentSlot: "breakfast", meal: { id: "next", slot: "snack" } });
  });

  it("never returns an already-eaten entry as actionable", () => {
    const result = selectNextMeal([entry("eaten", { status: "eaten" })], "me", atIst("08:00"));
    expect(result).toMatchObject({ kind: "done" });
    expect(result).not.toMatchObject({ kind: "meal" });
  });

  it("keeps an unplanned current slot empty and previews a later meal", () => {
    const result = selectNextMeal(
      [entry("dinner", { slot: "dinner", title: "Family curry" })],
      "me",
      atIst("12:00"),
    );
    expect(result).toMatchObject({
      kind: "empty",
      currentSlot: "lunch",
      later: { id: "dinner", slot: "dinner", title: "Family curry" },
    });
  });

  it("returns an honest empty state when there is no later meal", () => {
    expect(selectNextMeal([], "me", atIst("12:00"))).toEqual({
      kind: "empty",
      currentSlot: "lunch",
      later: null,
    });
  });

  it("uses tomorrow's breakfast after 22:30", () => {
    const result = selectNextMeal(
      [entry("tomorrow", { entryDate: TOMORROW, title: "Tomorrow poha" })],
      "me",
      atIst("22:30"),
    );
    expect(result).toMatchObject({
      kind: "done",
      currentSlot: null,
      tomorrowBreakfast: { id: "tomorrow", title: "Tomorrow poha" },
    });
  });

  it("reports no tomorrow plan when breakfast is missing or already logged", () => {
    expect(selectNextMeal([], "me", atIst("23:00"))).toMatchObject({
      kind: "done",
      tomorrowBreakfast: null,
    });
    expect(
      selectNextMeal(
        [entry("tomorrow", { entryDate: TOMORROW, status: "eaten" })],
        "me",
        atIst("23:00"),
      ),
    ).toMatchObject({ kind: "done", tomorrowBreakfast: null });
  });

  it("keeps a shared dish actionable for a member who has not logged it", () => {
    const shared = entry("shared-dinner", {
      slot: "dinner",
      memberId: null,
      status: "eaten",
      title: "Family curry",
    });
    expect(selectNextMeal([shared], "me", atIst("19:00"))).toMatchObject({
      kind: "meal",
      meal: { id: "shared-dinner", title: "Family curry" },
    });
    expect(
      selectNextMeal([shared], "me", atIst("19:00"), new Set([mealSlotKey(TODAY, "dinner")])),
    ).toMatchObject({ kind: "done" });
  });

  it("offers an uneaten dinner after 22:30 instead of claiming the day is done", () => {
    const dinner = entry("dinner", { slot: "dinner", title: "Late dal" });
    expect(selectNextMeal([dinner], "me", atIst("22:45"))).toMatchObject({
      kind: "meal",
      late: true,
      meal: { id: "dinner", title: "Late dal" },
    });
    expect(
      selectNextMeal([dinner], "me", atIst("22:45"), new Set([mealSlotKey(TODAY, "dinner")])),
    ).toMatchObject({ kind: "done" });
  });
});

describe("meal portions", () => {
  it("uses the caller's member_portions multiplier for a shared dinner", () => {
    const shared = entry("shared", {
      slot: "dinner",
      memberId: null,
      memberPortions: { me: 1.5, someoneElse: 2 },
      servingsBase: 3.5,
    });
    expect(portionForEntry(shared, "me")).toBe(1.5);
    expect(mealDetailsFor(shared, "me")).toMatchObject({ portion: 1.5, kcal: 600, shared: true });
  });

  it("uses servings_base for a personal entry and handles missing nutrition", () => {
    const personal = entry("personal", {
      servingsBase: 1.25,
      memberPortions: { me: 3 },
      kcalPerServing: null,
    });
    expect(portionForEntry(personal, "me")).toBe(1.25);
    expect(mealDetailsFor(personal, "me")).toMatchObject({ portion: 1.25, kcal: null, shared: false });
  });
});
