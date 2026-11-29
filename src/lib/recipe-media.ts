import { isMissingSchemaError } from "./errors";

export interface RecipeMediaInsertInput {
  recipe_id: string;
  kind: "image" | "video";
  url: string;
  label?: string | null;
}

type SupabaseInsertResult = {
  error: { code?: string | null; message?: string | null } | null;
};

type SupabaseDeleteBuilder = {
  eq: (col: string, val: string) => SupabaseDeleteBuilder & PromiseLike<SupabaseInsertResult>;
};

type SupabaseLike = {
  from: (table: "recipe_media") => {
    insert: (values: Record<string, unknown>[]) => PromiseLike<SupabaseInsertResult>;
    delete: () => SupabaseDeleteBuilder;
  };
};

/**
 * Insert recipe media rows scoped to the caller's household (per migration 0018),
 * falling back cleanly without `household_id` only if 0018 has not been applied yet.
 */
export async function insertRecipeMedia(
  supabase: SupabaseLike,
  rows: RecipeMediaInsertInput[],
  householdId: string | null | undefined,
): Promise<SupabaseInsertResult> {
  if (rows.length === 0) return { error: null };

  const scoped = rows.map((r) => ({
    recipe_id: r.recipe_id,
    kind: r.kind,
    url: r.url,
    label: r.label ?? null,
    ...(householdId ? { household_id: householdId } : {}),
  }));

  const first = await supabase.from("recipe_media").insert(scoped);
  if (first.error && householdId && isMissingSchemaError(first.error, "household_id")) {
    return supabase.from("recipe_media").insert(
      rows.map((r) => ({
        recipe_id: r.recipe_id,
        kind: r.kind,
        url: r.url,
        label: r.label ?? null,
      })),
    );
  }
  return first;
}

/**
 * Delete recipe media rows scoped to the caller's household when column exists,
 * falling back only if migration 0018 has not yet been applied.
 */
export async function deleteRecipeMedia(
  supabase: SupabaseLike,
  filter: { id?: string; recipe_id?: string },
  householdId: string | null | undefined,
): Promise<SupabaseInsertResult> {
  const col = filter.id ? "id" : "recipe_id";
  const val = filter.id ?? filter.recipe_id;
  if (!val) return { error: null };

  if (householdId) {
    const first = await supabase.from("recipe_media").delete().eq(col, val).eq("household_id", householdId);
    if (!first.error || !isMissingSchemaError(first.error, "household_id")) {
      return first;
    }
  }
  return supabase.from("recipe_media").delete().eq(col, val);
}
