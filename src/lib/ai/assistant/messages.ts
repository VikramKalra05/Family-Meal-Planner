export interface PanelMessageShape<TProposal = { action: Record<string, unknown>; summary: string }> {
  key: string;
  role: "user" | "assistant" | "system";
  content: string;
  image?: string;
  tools?: string[];
  proposal?: TProposal | null;
  state?: "pending" | "confirmed" | "cancelled" | "skipped";
  modelVia?: string;
}

export interface RawThreadRow<TProposal = { action: Record<string, unknown>; summary: string }> {
  role: "user" | "assistant" | "system";
  content: string;
  meta?: {
    tools?: string[] | null;
    proposal?: TProposal | null;
    model?: string | null;
    kind?: string | null;
  } | null;
}

/**
 * Reconstructs panel messages from persisted `ai_chat_messages` rows without
 * misreporting unconfirmed proposals as "handled" when a thread reloads.
 */
export function hydrateThreadMessages<TProposal = { action: Record<string, unknown>; summary: string }>(
  rows: RawThreadRow<TProposal>[],
): PanelMessageShape<TProposal>[] {
  return rows.map((m, i) => {
    const proposal = m.meta?.proposal ?? null;
    if (!proposal) {
      return {
        key: `h${i}`,
        role: m.role,
        content: m.content,
        tools: m.meta?.tools ?? undefined,
        proposal: null,
        modelVia: m.meta?.model ?? undefined,
      };
    }

    // Look ahead until the next user prompt or new proposal to see if a
    // confirmation message (`meta.kind === "confirmed"`) actually landed.
    let state: "pending" | "confirmed" | "skipped" = "pending";
    for (let j = i + 1; j < rows.length; j++) {
      const next = rows[j];
      if (next.meta?.kind === "confirmed") {
        state = "confirmed";
        break;
      }
      if (next.role === "user" || next.meta?.proposal) {
        state = "skipped";
        break;
      }
    }

    return {
      key: `h${i}`,
      role: m.role,
      content: m.content,
      tools: m.meta?.tools ?? undefined,
      proposal,
      modelVia: m.meta?.model ?? undefined,
      state,
    };
  });
}
