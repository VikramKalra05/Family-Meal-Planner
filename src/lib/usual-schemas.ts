import { z } from "zod";
import { isDiaryDateISO } from "@/lib/date";

const macro = (max: number) =>
  z.coerce.number()
    .refine(Number.isFinite, "Enter a finite number")
    .min(0, "Macros can't be negative")
    .max(max, "That value is too large");

export const saveUsualSchema = z.object({
  label: z.string().trim().min(1, "Name this usual").max(80, "Keep the name under 80 characters"),
  slot: z.enum(["breakfast", "lunch", "snack", "dinner"]),
  description: z.string().trim().max(120, "Keep the description under 120 characters").optional(),
  kcal: macro(5000),
  proteinG: macro(500),
  carbsG: macro(1000),
  fatG: macro(500),
  fiberG: z.preprocess(
    (value) => value === "" || value == null ? null : value,
    macro(200).nullable(),
  ),
});

export const logUsualSchema = z.object({
  usualId: z.string().uuid("That usual is no longer available"),
  date: z.string().refine(isDiaryDateISO, "Use a valid calendar date"),
});

export const deleteUsualSchema = z.object({
  usualId: z.string().uuid("That usual is no longer available"),
});
