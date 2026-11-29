import { describe, expect, it } from "vitest";
import { isMissingSchemaError, safeDbError } from "./errors";

describe("safeDbError", () => {
  it("never leaks internal Postgres table, policy, or constraint names", () => {
    const msg = safeDbError(
      {
        code: null,
        message: 'new row violates row-level security policy (USING expression) for table "push_subscriptions"',
      },
      "Could not save notification subscription",
      "push.subscribe",
    );
    expect(msg).toBe("Could not save notification subscription");
    expect(msg).not.toContain("push_subscriptions");
    expect(msg).not.toContain("row-level security");
  });

  it("maps well-known SQLSTATE codes cleanly", () => {
    expect(safeDbError({ code: "23505", message: "duplicate key value violates unique constraint foo_idx" })).toBe(
      "A matching record already exists.",
    );
    expect(safeDbError({ code: "42501", message: "permission denied for table profiles" })).toBe(
      "You do not have permission to perform that action.",
    );
    expect(safeDbError({ code: "22P02", message: 'invalid input syntax for type uuid: "bad"' })).toBe(
      "Invalid identifier or value format.",
    );
  });

  it("returns fallback when error is null or unknown", () => {
    expect(safeDbError(null, "Fallback message")).toBe("Fallback message");
    expect(safeDbError({ message: "unexpected internal detail" }, "Fallback message")).toBe("Fallback message");
  });
});

describe("isMissingSchemaError", () => {
  it("detects PostgREST schema cache and undefined column/function codes", () => {
    expect(isMissingSchemaError({ code: "PGRST204", message: "Could not find column" })).toBe(true);
    expect(isMissingSchemaError({ code: "42883", message: "function create_household_for_me does not exist" })).toBe(
      true,
    );
    expect(
      isMissingSchemaError(
        { message: "Could not find the 'household_id' column of 'recipe_media' in the schema cache" },
        "household_id",
      ),
    ).toBe(true);
    expect(
      isMissingSchemaError({ code: "42501", message: "new row violates row-level security policy" }, "household_id"),
    ).toBe(false);
  });
});
