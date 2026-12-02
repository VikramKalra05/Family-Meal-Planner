import { beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/supabase/server";
import { logUsualAction, saveUsualAction } from "./usuals-actions";

const mocks = vi.hoisted(() => ({
  profile: { id: "member-me", household_id: "house-me", role: "member" },
  revalidatePath: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/profile", () => ({
  requireFullProfile: vi.fn(async () => mocks.profile),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));

const initial = { error: null, ok: null, ts: 0 };
const usualId = "123e4567-e89b-42d3-a456-426614174000";

type QueryResult = { data: unknown; error: unknown; count?: number | null };

function query(result: QueryResult) {
  const promise = Promise.resolve(result);
  const builder = {
    select: vi.fn(),
    eq: vi.fn(),
    maybeSingle: vi.fn().mockResolvedValue(result),
    then: promise.then.bind(promise),
  };
  builder.select.mockReturnValue(builder);
  builder.eq.mockReturnValue(builder);
  return builder;
}

function logForm(): FormData {
  const form = new FormData();
  form.set("usualId", usualId);
  form.set("date", "2026-12-03");
  return form;
}

function saveForm(): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries({
    label: "2 rotis + dal",
    slot: "lunch",
    description: "2 rotis + dal",
    kcal: "450",
    proteinG: "18",
    carbsG: "65",
    fatG: "12",
    fiberG: "8",
  })) form.set(key, value);
  return form;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.profile.role = "member";
});

describe("logUsualAction", () => {
  it("fails closed for a template id that is not owned by the caller", async () => {
    const load = query({ data: null, error: null });
    const update = query({ data: null, error: null });
    const intakeInsert = vi.fn();
    const templateRoot = {
      select: vi.fn().mockReturnValue(load),
      update: vi.fn().mockReturnValue(update),
    };
    vi.mocked(createClient).mockResolvedValue({
      from: vi.fn((table: string) => table === "meal_templates" ? templateRoot : { insert: intakeInsert }),
    } as never);

    const result = await logUsualAction(initial, logForm());
    expect(result.error).toContain("does not belong");
    expect(load.eq).toHaveBeenCalledWith("member_id", "member-me");
    expect(load.eq).toHaveBeenCalledWith("household_id", "house-me");
    expect(intakeInsert).not.toHaveBeenCalled();
    expect(templateRoot.update).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("inserts the server-loaded macros and increments usage once", async () => {
    const templateRow = {
      id: usualId,
      label: "Morning chai",
      slot: "breakfast",
      description: null,
      kcal: "120.5",
      protein_g: "3.2",
      carbs_g: "15.4",
      fat_g: "4.1",
      fiber_g: null,
      times_used: 7,
    };
    const load = query({ data: templateRow, error: null });
    const updated = query({ data: null, error: null });
    const templateRoot = {
      select: vi.fn().mockReturnValue(load),
      update: vi.fn().mockReturnValue(updated),
    };
    const intakeInsert = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(createClient).mockResolvedValue({
      from: vi.fn((table: string) => table === "meal_templates" ? templateRoot : { insert: intakeInsert }),
    } as never);

    const result = await logUsualAction(initial, logForm());
    expect(result.error).toBeNull();
    expect(intakeInsert).toHaveBeenCalledTimes(1);
    expect(intakeInsert).toHaveBeenCalledWith(expect.objectContaining({
      member_id: "member-me",
      logged_on: "2026-12-03",
      slot: "breakfast",
      description: "Morning chai",
      kcal: 120.5,
      protein_g: 3.2,
      carbs_g: 15.4,
      fat_g: 4.1,
      fiber_g: null,
      source: "usual",
    }));
    expect(templateRoot.update).toHaveBeenCalledWith({
      times_used: 8,
      last_used_at: expect.any(String),
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/");
  });
});

describe("staff restrictions", () => {
  it("fails closed before any database read or write", async () => {
    mocks.profile.role = "staff";
    const save = await saveUsualAction(initial, saveForm());
    const log = await logUsualAction(initial, logForm());
    expect(save.error).toContain("family members");
    expect(log.error).toContain("family members");
    expect(createClient).not.toHaveBeenCalled();
  });
});

describe("saveUsualAction", () => {
  it("rejects a new template when the member already has twenty", async () => {
    const existing = query({ data: null, error: null });
    const count = query({ data: null, error: null, count: 20 });
    const templateRoot = {
      select: vi.fn((_columns: string, options?: { head?: boolean }) =>
        options?.head ? count : existing),
      upsert: vi.fn(),
    };
    vi.mocked(createClient).mockResolvedValue({
      from: vi.fn(() => templateRoot),
    } as never);

    const result = await saveUsualAction(initial, saveForm());
    expect(result.error).toContain("20 usuals");
    expect(templateRoot.upsert).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });
});
