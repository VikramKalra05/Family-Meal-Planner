import { describe, expect, it } from "vitest";
import {
  deriveUsualFromIntake,
  hasUsualCapacity,
  rankUsualsForSlot,
  type MealTemplate,
  type UsualIntakeItem,
} from "@/lib/usuals";
import { logUsualSchema, saveUsualSchema } from "@/lib/usual-schemas";

const item = (opts: Partial<UsualIntakeItem> = {}): UsualIntakeItem => ({
  description: "Chai",
  kcal: 100,
  protein_g: 2,
  carbs_g: 12,
  fat_g: 3,
  fiber_g: null,
  ...opts,
});

const template = (id: string, opts: Partial<MealTemplate> = {}): MealTemplate => ({
  id,
  member_id: "me",
  household_id: "house",
  label: id,
  slot: "breakfast",
  description: id,
  kcal: 100,
  protein_g: 2,
  carbs_g: 12,
  fat_g: 3,
  fiber_g: null,
  times_used: 0,
  last_used_at: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  ...opts,
});

describe("deriveUsualFromIntake", () => {
  it("aggregates descriptions and macros, then rounds to one decimal", () => {
    const draft = deriveUsualFromIntake([
      item({ description: " chai ", kcal: 100.04, protein_g: 1.05, carbs_g: 10.05, fat_g: 2.05 }),
      item({ description: "Toast", kcal: 200.04, protein_g: 3.05, carbs_g: 20.05, fat_g: 4.05, fiber_g: 1.25 }),
    ], "breakfast");
    expect(draft).toEqual({
      label: "chai + Toast",
      slot: "breakfast",
      description: "chai + Toast",
      kcal: 300.1,
      protein_g: 4.1,
      carbs_g: 30.1,
      fat_g: 6.1,
      fiber_g: 1.3,
    });
  });

  it("clamps totals and labels to schema limits", () => {
    const draft = deriveUsualFromIntake([
      item({ kcal: 4000, protein_g: 300, carbs_g: 600, fat_g: 300, fiber_g: 100 }),
      item({ kcal: 4000, protein_g: 300, carbs_g: 600, fat_g: 300, fiber_g: 150 }),
    ], "lunch", "x".repeat(90));
    expect(draft.label).toHaveLength(80);
    expect(draft).toMatchObject({
      kcal: 5000,
      protein_g: 500,
      carbs_g: 1000,
      fat_g: 500,
      fiber_g: 200,
    });
  });

  it("keeps fiber null when every source item omitted it", () => {
    expect(deriveUsualFromIntake([item(), item()], "breakfast").fiber_g).toBeNull();
  });

  it("rejects empty input, negative values and every non-finite macro", () => {
    expect(() => deriveUsualFromIntake([], "breakfast")).toThrow();
    for (const field of ["kcal", "protein_g", "carbs_g", "fat_g", "fiber_g"] as const) {
      expect(() => deriveUsualFromIntake([item({ [field]: -1 })], "breakfast")).toThrow();
      expect(() => deriveUsualFromIntake([item({ [field]: Number.NaN })], "breakfast")).toThrow();
      expect(() => deriveUsualFromIntake([item({ [field]: Number.POSITIVE_INFINITY })], "breakfast")).toThrow();
    }
    expect(() => deriveUsualFromIntake([
      item({ kcal: Number.MAX_VALUE }),
      item({ kcal: Number.MAX_VALUE }),
    ], "breakfast")).toThrow("not finite");
  });
});

describe("rankUsualsForSlot", () => {
  it("orders by recency, frequency and label, filters slots and returns at most four", () => {
    const recent = "2026-12-03T05:00:00Z";
    const ranked = rankUsualsForSlot([
      template("recent-low", { last_used_at: recent, times_used: 1 }),
      template("Alpha", { times_used: 2 }),
      template("older", { last_used_at: "2026-12-02T05:00:00Z", times_used: 99 }),
      template("Beta", { times_used: 2 }),
      template("Frequent", { times_used: 5 }),
      template("recent-high", { last_used_at: recent, times_used: 5 }),
      template("other-slot", { slot: "lunch", last_used_at: "2026-12-04T05:00:00Z" }),
    ], "breakfast");
    expect(ranked.map((entry) => entry.id)).toEqual(["recent-high", "recent-low", "older", "Frequent"]);
  });

  it("uses label order to break equal frequency ties inside the four-chip window", () => {
    const ranked = rankUsualsForSlot([
      template("Beta", { times_used: 2 }),
      template("Alpha", { times_used: 2 }),
      template("Gamma", { times_used: 0 }),
    ], "breakfast");
    expect(ranked.map((entry) => entry.label)).toEqual(["Alpha", "Beta", "Gamma"]);
  });
});

describe("usual capacity", () => {
  it("allows updates at the cap but rejects a twenty-first new template", () => {
    expect(hasUsualCapacity(19, false)).toBe(true);
    expect(hasUsualCapacity(20, false)).toBe(false);
    expect(hasUsualCapacity(20, true)).toBe(true);
  });
});

describe("usual form schemas", () => {
  const valid = {
    label: "Morning chai",
    slot: "breakfast",
    description: "Chai with less sugar",
    kcal: "120.5",
    proteinG: "3",
    carbsG: "15",
    fatG: "4",
    fiberG: "0",
  };

  it("accepts valid numeric strings and rejects negative, non-finite or oversized values", () => {
    expect(saveUsualSchema.safeParse(valid).success).toBe(true);
    expect(saveUsualSchema.parse({ ...valid, fiberG: "" }).fiberG).toBeNull();
    expect(saveUsualSchema.safeParse({ ...valid, proteinG: "-1" }).success).toBe(false);
    expect(saveUsualSchema.safeParse({ ...valid, kcal: "Infinity" }).success).toBe(false);
    expect(saveUsualSchema.safeParse({ ...valid, carbsG: "1001" }).success).toBe(false);
    expect(saveUsualSchema.safeParse({ ...valid, label: "x".repeat(81) }).success).toBe(false);
    expect(saveUsualSchema.safeParse({ ...valid, slot: "brunch" }).success).toBe(false);
  });

  it("rejects malformed log ids and diary dates", () => {
    expect(logUsualSchema.safeParse({ usualId: "not-a-uuid", date: "2026-12-03" }).success).toBe(false);
    expect(logUsualSchema.safeParse({
      usualId: "123e4567-e89b-42d3-a456-426614174000",
      date: "2026-02-30",
    }).success).toBe(false);
  });
});
