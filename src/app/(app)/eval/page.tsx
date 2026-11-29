import Link from "next/link";
import { redirect } from "next/navigation";
import { EvalRun } from "./eval-run";
import { requireFullProfile } from "@/lib/profile";

export const instant = false;

export default async function EvalPage() {
  const profile = await requireFullProfile();
  if (profile.role !== "owner") redirect("/");

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <div>
        <Link href="/settings" className="text-xs font-bold text-neutral-600 hover:text-neutral-900">
          ← Settings
        </Link>
        <h1 className="mt-2 text-xl font-semibold tracking-tight">Evaluation</h1>
        <p className="text-sm text-neutral-600">
          Report-grade experiments over the deterministic planner and household logs — zero LLM calls required.
        </p>
      </div>

      <section className="rounded-none border-2 border-neutral-900 bg-white p-6 shadow-[4px_4px_0_#111]">
        <div className="mb-4 grid gap-3 sm:grid-cols-2">
          <div>
            <h2 className="text-xs font-extrabold uppercase tracking-widest">E1 · plan adherence</h2>
            <p className="mt-1 text-xs text-neutral-600">
              Generates five weeks and measures how far each planned dish lands from the eater&apos;s slot target
              (breakfast 25% · lunch 35% · snack 10% · dinner 30%).
            </p>
          </div>
          <div>
            <h2 className="text-xs font-extrabold uppercase tracking-widest">E2 · verification audit</h2>
            <p className="mt-1 text-xs text-neutral-600">
              Tracks IFCT-computed vs AI-estimated recipe coverage and custom-ai ingredient spread against the master
              ingredient table.
            </p>
          </div>
          <div>
            <h2 className="text-xs font-extrabold uppercase tracking-widest">E3 · real-world adherence</h2>
            <p className="mt-1 text-xs text-neutral-600">
              Measures last-30-day eaten vs skipped plan entries, off-plan intake log share, and daily logged calorie
              deltas.
            </p>
          </div>
          <div>
            <h2 className="text-xs font-extrabold uppercase tracking-widest">E4 · constraint compliance</h2>
            <p className="mt-1 text-xs text-neutral-600">
              Counts diet-rule and allergen-safety violations across every generated entry (expected value: 0).
            </p>
          </div>
        </div>
        <EvalRun />
      </section>
    </div>
  );
}
