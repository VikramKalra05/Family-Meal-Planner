export interface E2RecipeInput {
  sourceType: string;
  method: "computed" | "ai_estimated" | null;
  kcal: number | null;
  proteinG: number | null;
}

export interface E2IngredientInput {
  category: string | null;
  householdId: string | null;
  kcalPer100g: number;
  proteinPer100g: number;
}

export interface E2Metrics {
  recipesTotal: number;
  computedCount: number;
  aiEstimatedCount: number;
  uncomputedCount: number;
  /** Percentage of rated recipes computed deterministically from IFCT-backed ingredients (null if none rated). */
  verifiedSharePct: number | null;
  masterIngredientCount: number;
  customAiIngredientCount: number;
  meanMasterKcalPer100g: number | null;
  meanCustomAiKcalPer100g: number | null;
  /** Absolute percentage divergence between custom-ai and master mean kcal/100g (null if zero custom-ai). */
  kcalSpreadVsMasterPct: number | null;
}

export interface E3PlanEntryInput {
  entryDate: string;
  status: string;
}

export interface E3IntakeLogInput {
  memberId: string;
  loggedOn: string;
  source: string;
  kcal: number;
}

export interface E3Metrics {
  windowDays: number;
  planEntriesCount: number;
  eatenCount: number;
  skippedCount: number;
  cookedCount: number;
  plannedCount: number;
  /** eaten / (eaten + skipped) as %; null when no entries have reached eaten or skipped. */
  resolvedAdherencePct: number | null;
  intakeLogsCount: number;
  onPlanLogCount: number;
  offPlanLogCount: number;
  /** offPlanLogCount / intakeLogsCount as %; null when zero logs exist in window. */
  offPlanSharePct: number | null;
  loggedMemberDays: number;
  /** Mean |daily logged kcal - member target| / member target (%) over logged member-days; null if none. */
  meanDayKcalDeltaPct: number | null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function meanOf(values: number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/**
 * Deterministic E2 metric computation: tracks IFCT-verified vs AI-estimated
 * recipe coverage and custom-ai ingredient caloric spread vs the master table.
 */
export function computeE2Metrics(
  recipes: E2RecipeInput[],
  ingredients: E2IngredientInput[],
): E2Metrics {
  let computedCount = 0;
  let aiEstimatedCount = 0;
  let uncomputedCount = 0;

  for (const r of recipes) {
    if (r.method === "computed") computedCount += 1;
    else if (r.method === "ai_estimated") aiEstimatedCount += 1;
    else uncomputedCount += 1;
  }

  const ratedCount = computedCount + aiEstimatedCount;
  const verifiedSharePct = ratedCount > 0 ? round1((computedCount / ratedCount) * 100) : null;

  const masterKcal: number[] = [];
  const customAiKcal: number[] = [];

  for (const ing of ingredients) {
    if (ing.householdId === null && Number.isFinite(ing.kcalPer100g)) {
      masterKcal.push(ing.kcalPer100g);
    }
    if (ing.category === "custom-ai" && Number.isFinite(ing.kcalPer100g)) {
      customAiKcal.push(ing.kcalPer100g);
    }
  }

  const rawMasterMean = meanOf(masterKcal);
  const rawCustomMean = meanOf(customAiKcal);

  const kcalSpreadVsMasterPct =
    rawMasterMean != null && rawMasterMean > 0 && rawCustomMean != null
      ? round1((Math.abs(rawCustomMean - rawMasterMean) / rawMasterMean) * 100)
      : null;

  return {
    recipesTotal: recipes.length,
    computedCount,
    aiEstimatedCount,
    uncomputedCount,
    verifiedSharePct,
    masterIngredientCount: masterKcal.length,
    customAiIngredientCount: customAiKcal.length,
    meanMasterKcalPer100g: rawMasterMean == null ? null : round1(rawMasterMean),
    meanCustomAiKcalPer100g: rawCustomMean == null ? null : round1(rawCustomMean),
    kcalSpreadVsMasterPct,
  };
}

/**
 * Deterministic E3 metric computation: measures plan execution (eaten vs skipped),
 * off-plan intake share (manual form + Rasoi AI logs vs planned dishes), and daily
 * logged calorie delta against each member's current daily calorie target.
 */
export function computeE3Metrics(params: {
  windowDays: number;
  planEntries: E3PlanEntryInput[];
  intakeLogs: E3IntakeLogInput[];
  memberTargetKcalById: Record<string, number>;
}): E3Metrics {
  const { windowDays, planEntries, intakeLogs, memberTargetKcalById } = params;

  let eatenCount = 0;
  let skippedCount = 0;
  let cookedCount = 0;
  let plannedCount = 0;

  for (const e of planEntries) {
    if (e.status === "eaten") eatenCount += 1;
    else if (e.status === "skipped") skippedCount += 1;
    else if (e.status === "cooked") cookedCount += 1;
    else if (e.status === "planned") plannedCount += 1;
  }

  const resolvedTotal = eatenCount + skippedCount;
  const resolvedAdherencePct = resolvedTotal > 0 ? round1((eatenCount / resolvedTotal) * 100) : null;

  let onPlanLogCount = 0;
  let offPlanLogCount = 0;
  const dailyTotals = new Map<string, { memberId: string; kcal: number }>();

  for (const log of intakeLogs) {
    if (log.source === "plan") onPlanLogCount += 1;
    else offPlanLogCount += 1;

    if (!Number.isFinite(log.kcal) || log.kcal < 0) continue;
    const key = `${log.memberId}:${log.loggedOn}`;
    const existing = dailyTotals.get(key);
    if (existing) existing.kcal += log.kcal;
    else dailyTotals.set(key, { memberId: log.memberId, kcal: log.kcal });
  }

  const dayGaps: number[] = [];
  for (const day of dailyTotals.values()) {
    const target = memberTargetKcalById[day.memberId];
    if (!target || target <= 0) continue;
    dayGaps.push((Math.abs(day.kcal - target) / target) * 100);
  }

  const offPlanSharePct =
    intakeLogs.length > 0 ? round1((offPlanLogCount / intakeLogs.length) * 100) : null;
  const rawDayDelta = meanOf(dayGaps);

  return {
    windowDays,
    planEntriesCount: planEntries.length,
    eatenCount,
    skippedCount,
    cookedCount,
    plannedCount,
    resolvedAdherencePct,
    intakeLogsCount: intakeLogs.length,
    onPlanLogCount,
    offPlanLogCount,
    offPlanSharePct,
    loggedMemberDays: dayGaps.length,
    meanDayKcalDeltaPct: rawDayDelta == null ? null : round1(rawDayDelta),
  };
}
