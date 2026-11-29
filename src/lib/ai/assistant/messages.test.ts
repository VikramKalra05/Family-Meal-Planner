import { describe, expect, it } from "vitest";
import { hydrateThreadMessages, type RawThreadRow } from "./messages";

const SAMPLE_PROPOSAL = {
  action: { action: "log_weight", weight_kg: 71.5 } as const,
  summary: "Log 71.5 kg for today",
};

describe("hydrateThreadMessages", () => {
  it("keeps the latest unconfirmed proposal pending after reload", () => {
    const rows: RawThreadRow[] = [
      { role: "user", content: "log my weight 71.5", meta: null },
      {
        role: "assistant",
        content: "Ready when you confirm.",
        meta: { proposal: SAMPLE_PROPOSAL },
      },
    ];

    const out = hydrateThreadMessages(rows);
    expect(out[1]?.state).toBe("pending");
  });

  it("marks a proposal confirmed when followed by a confirmation record", () => {
    const rows: RawThreadRow[] = [
      { role: "user", content: "log my weight 71.5", meta: null },
      {
        role: "assistant",
        content: "Ready when you confirm.",
        meta: { proposal: SAMPLE_PROPOSAL },
      },
      {
        role: "assistant",
        content: "✅ Logged 71.5 kg for today.",
        meta: { kind: "confirmed" },
      },
    ];

    const out = hydrateThreadMessages(rows);
    expect(out[1]?.state).toBe("confirmed");
  });

  it("marks older ignored proposals skipped rather than handled when user moved on", () => {
    const rows: RawThreadRow[] = [
      { role: "user", content: "log 71.5", meta: null },
      {
        role: "assistant",
        content: "Confirm?",
        meta: { proposal: SAMPLE_PROPOSAL },
      },
      { role: "user", content: "never mind, what is for dinner?", meta: null },
    ];

    const out = hydrateThreadMessages(rows);
    expect(out[1]?.state).toBe("skipped");
  });
});
