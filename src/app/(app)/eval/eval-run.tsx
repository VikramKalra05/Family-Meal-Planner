"use client";

import { useState, useTransition } from "react";
import { runEvalAction, type EvalResult } from "./actions";
import { AiWorking } from "@/components/ai-working";

export function EvalRun() {
  const [result, setResult] = useState<EvalResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [running, start] = useTransition();

  async function handleCopyJson() {
    if (!result) return;
    try {
      await navigator.clipboard?.writeText(JSON.stringify(result, null, 2));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Clipboard unavailable — expand Raw JSON below to copy.");
    }
  }

  return (
    <div className="space-y-4" aria-busy={running}>
      <button
        type="button"
        disabled={running}
        onClick={() => {
          setError(null);
          setCopied(false);
          start(async () => {
            const res = await runEvalAction();
            if ("error" in res) setError(res.error);
            else setResult(res.result);
          });
        }}
        className={`min-h-[44px] rounded-none border-2 border-neutral-900 bg-emerald-400 px-5 py-3 text-sm font-extrabold uppercase tracking-wide text-neutral-900 shadow-[3px_3px_0_#111] transition-all hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-[1px_1px_0_#111] disabled:opacity-60 ${
          running ? "nb-loading cursor-wait" : ""
        }`}
      >
        {running ? "◌ Running E1–E4…" : "▶ Run E1–E4 (5 plans + live audit)"}
      </button>

      {running && (
        <AiWorking
          label="Running E1–E4 evaluation…"
          hint="The deterministic engine generates five weeks, checks constraint compliance, and audits IFCT coverage and 30-day adherence. No AI calls."
        />
      )}

      {error && <p className="text-sm font-bold text-red-600">{error}</p>}

      {result && (
        <div className="nb-stamp space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="border-2 border-neutral-900 bg-lime-200 p-4 shadow-[3px_3px_0_#111]">
              <p className="text-[10px] font-extrabold uppercase tracking-widest text-neutral-700">E1 · mean kcal gap</p>
              <p className="text-3xl font-extrabold">{result.meanKcalGapPct}%</p>
              <p className="text-xs text-neutral-700">worst entry: {result.worstKcalGapPct}% off slot target</p>
            </div>
            <div className={`border-2 border-neutral-900 p-4 shadow-[3px_3px_0_#111] ${result.violations.length === 0 ? "bg-lime-200" : "bg-red-200"}`}>
              <p className="text-[10px] font-extrabold uppercase tracking-widest text-neutral-700">E4 · constraint violations</p>
              <p className="text-3xl font-extrabold">{result.violations.length}</p>
              <p className="text-xs text-neutral-700">
                across {result.entriesTotal} entries · {result.runs} generations (target: 0)
              </p>
            </div>
            <div className="border-2 border-neutral-900 bg-yellow-200 p-4 shadow-[3px_3px_0_#111]">
              <p className="text-[10px] font-extrabold uppercase tracking-widest text-neutral-700">E2 · IFCT-verified share</p>
              <p className="text-3xl font-extrabold">
                {result.e2.verifiedSharePct == null ? "—" : `${result.e2.verifiedSharePct}%`}
              </p>
              <p className="text-xs text-neutral-700">
                {result.e2.computedCount} computed · {result.e2.aiEstimatedCount} AI-est ·{" "}
                {result.e2.customAiIngredientCount} custom-ai ingredients
              </p>
              {result.e2.kcalSpreadVsMasterPct != null && (
                <p className="mt-1 text-xs font-medium text-neutral-800">
                  custom-ai spread: ±{result.e2.kcalSpreadVsMasterPct}% vs master mean (
                  {result.e2.meanMasterKcalPer100g} kcal/100g)
                </p>
              )}
            </div>
            <div className="border-2 border-neutral-900 bg-sky-200 p-4 shadow-[3px_3px_0_#111]">
              <p className="text-[10px] font-extrabold uppercase tracking-widest text-neutral-700">
                E3 · adherence ({result.e3.windowDays}d)
              </p>
              <p className="text-3xl font-extrabold">
                {result.e3.resolvedAdherencePct == null ? "—" : `${result.e3.resolvedAdherencePct}%`}
              </p>
              <p className="text-xs text-neutral-700">
                {result.e3.eatenCount} eaten / {result.e3.skippedCount} skipped ·{" "}
                {result.e3.offPlanLogCount}/{result.e3.intakeLogsCount} off-plan logs
              </p>
              {result.e3.meanDayKcalDeltaPct != null && (
                <p className="mt-1 text-xs font-medium text-neutral-800">
                  mean logged-day delta: ±{result.e3.meanDayKcalDeltaPct}% across {result.e3.loggedMemberDays}{" "}
                  member-days
                </p>
              )}
            </div>
          </div>
          {result.violations.length > 0 && (
            <ul className="space-y-1 text-xs">
              {result.violations.slice(0, 10).map((v, i) => (
                <li key={i}>
                  ⚠ <span className="font-bold">{v.recipe}</span> for {v.member} — {v.rule}
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={handleCopyJson}
              className="inline-flex min-h-[36px] items-center rounded-none border-2 border-neutral-900 bg-white px-3 py-1.5 text-xs font-extrabold uppercase tracking-wide text-neutral-900 shadow-[2px_2px_0_#111] hover:bg-amber-50"
            >
              {copied ? "✓ Copied JSON" : "Copy report JSON"}
            </button>
          </div>
          <details>
            <summary className="cursor-pointer text-xs font-extrabold uppercase tracking-wide text-neutral-600 hover:text-neutral-900">
              Raw JSON (for the report)
            </summary>
            <pre className="mt-2 overflow-x-auto border-2 border-neutral-900 bg-white p-3 text-[11px]">
              {JSON.stringify(result, null, 2)}
            </pre>
          </details>
        </div>
      )}
    </div>
  );
}
