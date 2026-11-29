import { describe, expect, it } from "vitest";
import { computeE2Metrics, computeE3Metrics } from "./eval-metrics";

describe("computeE2Metrics", () => {
  it("computes IFCT verification rate and custom-ai kcal divergence", () => {
    const e2 = computeE2Metrics(
      [
        { sourceType: "seed", method: "computed", kcal: 320, proteinG: 14 },
        { sourceType: "user", method: "computed", kcal: 410, proteinG: 18 },
        { sourceType: "reel", method: "ai_estimated", kcal: 540, proteinG: 20 },
        { sourceType: "user", method: null, kcal: null, proteinG: null },
      ],
      [
        { category: "grains", householdId: null, kcalPer100g: 350, proteinPer100g: 10 },
        { category: "pulse", householdId: null, kcalPer100g: 150, proteinPer100g: 9 },
        { category: "custom-ai", householdId: "hh-1", kcalPer100g: 300, proteinPer100g: 12 },
      ],
    );

    expect(e2).toEqual({
      recipesTotal: 4,
      computedCount: 2,
      aiEstimatedCount: 1,
      uncomputedCount: 1,
      verifiedSharePct: 66.7,
      masterIngredientCount: 2,
      customAiIngredientCount: 1,
      meanMasterKcalPer100g: 250,
      meanCustomAiKcalPer100g: 300,
      kcalSpreadVsMasterPct: 20,
    });
  });

  it("handles empty recipes and zero custom-ai ingredients without NaN or division by zero", () => {
    const e2 = computeE2Metrics([], []);
    expect(e2).toEqual({
      recipesTotal: 0,
      computedCount: 0,
      aiEstimatedCount: 0,
      uncomputedCount: 0,
      verifiedSharePct: null,
      masterIngredientCount: 0,
      customAiIngredientCount: 0,
      meanMasterKcalPer100g: null,
      meanCustomAiKcalPer100g: null,
      kcalSpreadVsMasterPct: null,
    });
  });
});

describe("computeE3Metrics", () => {
  it("computes plan adherence, off-plan share, and mean daily calorie delta", () => {
    const e3 = computeE3Metrics({
      windowDays: 30,
      planEntries: [
        { entryDate: "2026-11-28", status: "eaten" },
        { entryDate: "2026-11-28", status: "eaten" },
        { entryDate: "2026-11-28", status: "skipped" },
        { entryDate: "2026-11-29", status: "cooked" },
        { entryDate: "2026-11-29", status: "planned" },
      ],
      intakeLogs: [
        { memberId: "m1", loggedOn: "2026-11-28", source: "plan", kcal: 1400 },
        { memberId: "m1", loggedOn: "2026-11-28", source: "ai_chat", kcal: 400 },
        { memberId: "m1", loggedOn: "2026-11-29", source: "form", kcal: 2200 },
      ],
      memberTargetKcalById: { m1: 2000 },
    });

    // Day 1: 1800 vs 2000 = 10%, Day 2: 2200 vs 2000 = 10% => mean = 10%
    expect(e3).toEqual({
      windowDays: 30,
      planEntriesCount: 5,
      eatenCount: 2,
      skippedCount: 1,
      cookedCount: 1,
      plannedCount: 1,
      resolvedAdherencePct: 66.7,
      intakeLogsCount: 3,
      onPlanLogCount: 1,
      offPlanLogCount: 2,
      offPlanSharePct: 66.7,
      loggedMemberDays: 2,
      meanDayKcalDeltaPct: 10,
    });
  });

  it("handles zero logs and zero resolved plan entries cleanly", () => {
    const e3 = computeE3Metrics({
      windowDays: 30,
      planEntries: [{ entryDate: "2026-11-29", status: "planned" }],
      intakeLogs: [],
      memberTargetKcalById: { m1: 2000 },
    });

    expect(e3).toEqual({
      windowDays: 30,
      planEntriesCount: 1,
      eatenCount: 0,
      skippedCount: 0,
      cookedCount: 0,
      plannedCount: 1,
      resolvedAdherencePct: null,
      intakeLogsCount: 0,
      onPlanLogCount: 0,
      offPlanLogCount: 0,
      offPlanSharePct: null,
      loggedMemberDays: 0,
      meanDayKcalDeltaPct: null,
    });
  });
});
