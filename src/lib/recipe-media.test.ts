import { describe, expect, it, vi } from "vitest";
import { deleteRecipeMedia, insertRecipeMedia } from "./recipe-media";

describe("insertRecipeMedia", () => {
  it("scopes rows to household_id when migration 0018 column exists", async () => {
    const insert = vi.fn().mockResolvedValue({ error: null });
    const supabase = { from: () => ({ insert, delete: vi.fn() as never }) };

    const res = await insertRecipeMedia(
      supabase,
      [{ recipe_id: "r1", kind: "video", url: "https://youtu.be/abc", label: "Clip" }],
      "hh-1",
    );

    expect(res.error).toBeNull();
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledWith([
      { recipe_id: "r1", kind: "video", url: "https://youtu.be/abc", label: "Clip", household_id: "hh-1" },
    ]);
  });

  it("falls back cleanly without household_id when migration 0018 is pending", async () => {
    const insert = vi
      .fn()
      .mockResolvedValueOnce({
        error: {
          code: "PGRST204",
          message: "Could not find the 'household_id' column of 'recipe_media' in the schema cache",
        },
      })
      .mockResolvedValueOnce({ error: null });
    const supabase = { from: () => ({ insert, delete: vi.fn() as never }) };

    const res = await insertRecipeMedia(
      supabase,
      [{ recipe_id: "r1", kind: "image", url: "https://example.com/a.jpg" }],
      "hh-1",
    );

    expect(res.error).toBeNull();
    expect(insert).toHaveBeenCalledTimes(2);
    expect(insert).toHaveBeenNthCalledWith(2, [
      { recipe_id: "r1", kind: "image", url: "https://example.com/a.jpg", label: null },
    ]);
  });
});

describe("deleteRecipeMedia", () => {
  it("adds household_id filter when column exists", async () => {
    const calls: [string, string][] = [];
    const builder = {
      eq(col: string, val: string) {
        calls.push([col, val]);
        return builder;
      },
      then(resolve: (v: { error: null }) => void) {
        return Promise.resolve({ error: null }).then(resolve);
      },
    };
    const supabase = { from: () => ({ insert: vi.fn(), delete: () => builder as never }) };

    const res = await deleteRecipeMedia(supabase, { id: "m1" }, "hh-1");
    expect(res.error).toBeNull();
    expect(calls).toEqual([
      ["id", "m1"],
      ["household_id", "hh-1"],
    ]);
  });
});
