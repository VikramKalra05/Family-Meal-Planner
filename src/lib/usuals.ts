import type { MealSlot } from "@/lib/db-types";

export const MAX_USUALS_PER_MEMBER = 20;
export const USUAL_CHIP_LIMIT = 4;

export interface MealTemplate {
  id: string;
  member_id: string;
  household_id: string;
  label: string;
  slot: MealSlot;
  description: string | null;
  kcal: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  fiber_g: number | null;
  times_used: number;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface UsualIntakeItem {
  description: string | null;
  kcal: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  fiber_g: number | null;
}

export interface UsualDraft {
  label: string;
  slot: MealSlot;
  description: string | null;
  kcal: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  fiber_g: number | null;
}

const MACRO_LIMITS = {
  kcal: 5000,
  protein_g: 500,
  carbs_g: 1000,
  fat_g: 500,
  fiber_g: 200,
} as const;

type MacroField = keyof typeof MACRO_LIMITS;

function validateMacro(value: number, field: MacroField): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${field} must be a finite, non-negative number`);
  }
}

function sumMacro(items: UsualIntakeItem[], field: Exclude<MacroField, "fiber_g">): number;
function sumMacro(items: UsualIntakeItem[], field: "fiber_g"): number | null;
function sumMacro(items: UsualIntakeItem[], field: MacroField): number | null {
  if (field === "fiber_g" && items.every((item) => item.fiber_g == null)) return null;
  const total = items.reduce((sum, item) => {
    const value = field === "fiber_g" ? item.fiber_g ?? 0 : item[field];
    return sum + value;
  }, 0);
  if (!Number.isFinite(total)) throw new Error(`${field} total is not finite`);
  return Math.round(Math.min(MACRO_LIMITS[field], total) * 10) / 10;
}

/** Aggregates one or more logged items into schema-safe template values. */
export function deriveUsualFromIntake(
  items: UsualIntakeItem[],
  slot: MealSlot,
  label?: string,
): UsualDraft {
  if (items.length === 0) throw new Error("At least one intake item is required");
  for (const item of items) {
    validateMacro(item.kcal, "kcal");
    validateMacro(item.protein_g, "protein_g");
    validateMacro(item.carbs_g, "carbs_g");
    validateMacro(item.fat_g, "fat_g");
    if (item.fiber_g != null) validateMacro(item.fiber_g, "fiber_g");
  }

  const description = items
    .map((item) => item.description?.trim() ?? "")
    .filter(Boolean)
    .join(" + ") || null;
  const requestedLabel = label?.trim() || description || "My usual";
  const safeLabel = requestedLabel.slice(0, 80).trim() || "My usual";

  return {
    label: safeLabel,
    slot,
    description,
    kcal: sumMacro(items, "kcal"),
    protein_g: sumMacro(items, "protein_g"),
    carbs_g: sumMacro(items, "carbs_g"),
    fat_g: sumMacro(items, "fat_g"),
    fiber_g: sumMacro(items, "fiber_g"),
  };
}

function lastUsedTimestamp(value: string | null): number | null {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

/** Most recently used first, then frequency, then a deterministic label tie-break. */
export function rankUsualsForSlot(
  templates: MealTemplate[],
  slot: MealSlot,
): MealTemplate[] {
  return templates
    .filter((template) => template.slot === slot)
    .sort((a, b) => {
      const aUsed = lastUsedTimestamp(a.last_used_at);
      const bUsed = lastUsedTimestamp(b.last_used_at);
      if (aUsed != null || bUsed != null) {
        if (aUsed == null) return 1;
        if (bUsed == null) return -1;
        if (aUsed !== bUsed) return bUsed - aUsed;
      }
      if (a.times_used !== b.times_used) return b.times_used - a.times_used;
      return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
    })
    .slice(0, USUAL_CHIP_LIMIT);
}

/** Updating an existing usual stays possible at the cap; new ones do not. */
export function hasUsualCapacity(existingCount: number, isUpdate: boolean): boolean {
  return isUpdate || existingCount < MAX_USUALS_PER_MEMBER;
}
