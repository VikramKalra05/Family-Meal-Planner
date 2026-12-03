import Link from "next/link";
import { SubmitButton } from "@/components/submit-button";
import { setEntryStatusAction } from "@/app/(app)/week/actions";
import { mondayOf } from "@/lib/planner";
import type { NextMealDetails, NextMealSelection } from "@/lib/next-meal";
import type { MealSlot } from "@/lib/db-types";

const SLOT_LABEL: Record<MealSlot, string> = {
  breakfast: "Breakfast",
  lunch: "Lunch",
  snack: "Snack",
  dinner: "Dinner",
};

const secondaryAction =
  "inline-flex min-h-[44px] w-full items-center justify-center rounded-none border-2 border-neutral-900 bg-white px-4 py-2 text-center text-xs font-extrabold uppercase tracking-wide text-neutral-900 shadow-[2px_2px_0_#111] nb-press sm:w-auto";

function MealSummary({ meal }: { meal: NextMealDetails }) {
  return (
    <div className="min-w-0">
      <Link href={`/recipes/${meal.recipeId}`} className="text-xl font-extrabold leading-tight hover:underline">
        {meal.title}
      </Link>
      <p className="mt-1 text-sm font-semibold text-neutral-700">
        {meal.portion}× serving
        {meal.kcal != null ? ` · ${meal.kcal} kcal for you` : " · kcal unavailable"}
      </p>
    </div>
  );
}

export function NextMealCard({
  selection,
  today,
  timeLabel,
}: {
  selection: NextMealSelection;
  today: string;
  /** Preformatted on the server; no client clock or hydration mismatch. */
  timeLabel: string;
}) {
  if (selection.kind === "done") {
    return (
      <section className="rounded-none border-2 border-neutral-900 bg-lime-200 p-5 shadow-[4px_4px_0_#111]" aria-labelledby="next-meal-title">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-[10px] font-extrabold uppercase tracking-widest text-neutral-600">Next meal</p>
            <h2 id="next-meal-title" className="mt-1 text-xl font-extrabold">Today&apos;s meals are done</h2>
          </div>
          <span className="text-[10px] font-extrabold uppercase tracking-wide text-neutral-600">{timeLabel} IST</span>
        </div>
        {selection.tomorrowBreakfast ? (
          <div className="mt-3 border-t-2 border-dashed border-neutral-900 pt-3">
            <p className="text-[10px] font-extrabold uppercase tracking-widest text-neutral-600">Tomorrow · breakfast</p>
            <div className="mt-1">
              <MealSummary meal={selection.tomorrowBreakfast} />
            </div>
          </div>
        ) : (
          <p className="mt-3 text-sm font-semibold text-neutral-700">No plan yet for tomorrow&apos;s breakfast.</p>
        )}
        <Link href="/week" className={`${secondaryAction} mt-4`}>Open week planner →</Link>
      </section>
    );
  }

  if (selection.kind === "empty") {
    return (
      <section className="rounded-none border-2 border-neutral-900 bg-white p-5 shadow-[4px_4px_0_#111]" aria-labelledby="next-meal-title">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-[10px] font-extrabold uppercase tracking-widest text-neutral-500">Next meal · {SLOT_LABEL[selection.currentSlot]}</p>
            <h2 id="next-meal-title" className="mt-1 text-xl font-extrabold">Nothing planned for {selection.currentSlot}</h2>
          </div>
          <span className="text-[10px] font-extrabold uppercase tracking-wide text-neutral-500">{timeLabel} IST</span>
        </div>
        <p className="mt-2 text-sm text-neutral-600">Choose something in the week planner, or log what you actually ate.</p>
        <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <Link href="/week" className={secondaryAction}>Week planner →</Link>
          <Link href={`/?d=${today}&add=${selection.currentSlot}#intake`} className={`${secondaryAction} bg-yellow-300`}>
            Log something else
          </Link>
        </div>
        {selection.later && (
          <p className="mt-4 border-t-2 border-dashed border-neutral-200 pt-3 text-sm font-semibold text-neutral-700">
            Later today: {selection.later.slot} — <Link href={`/recipes/${selection.later.recipeId}`} className="underline">{selection.later.title}</Link>
          </p>
        )}
      </section>
    );
  }

  const { meal } = selection;
  return (
    <section className="rounded-none border-2 border-neutral-900 bg-yellow-300 p-5 shadow-[4px_4px_0_#111]" aria-labelledby="next-meal-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-[10px] font-extrabold uppercase tracking-widest text-neutral-600">
            {selection.late ? "Late log" : "Next meal"} · {SLOT_LABEL[meal.slot]}{meal.shared ? " · family" : ""}
          </p>
          <div className="mt-1">
            <h2 id="next-meal-title" className="text-xl font-extrabold leading-tight">
              <Link href={`/recipes/${meal.recipeId}`} className="hover:underline">{meal.title}</Link>
            </h2>
            <p className="mt-1 text-sm font-semibold text-neutral-700">
              {meal.portion}× serving{meal.kcal != null ? ` · ${meal.kcal} kcal for you` : " · kcal unavailable"}
            </p>
          </div>
        </div>
        <span className="border-2 border-neutral-900 bg-white px-2 py-1 text-[10px] font-extrabold uppercase tracking-wide">{timeLabel} IST</span>
      </div>
      <div className="mt-4 flex flex-col gap-2 border-t-2 border-dashed border-neutral-900 pt-4 sm:flex-row sm:flex-wrap">
        <form action={setEntryStatusAction} className="w-full sm:w-auto">
          <input type="hidden" name="entryId" value={meal.id} />
          <input type="hidden" name="status" value="eaten" />
          <SubmitButton
            pendingText="◌ Logging…"
            ariaLabel={`I ate ${meal.title}`}
            className="min-h-[44px] w-full rounded-none border-2 border-neutral-900 bg-emerald-400 px-5 py-2.5 text-sm font-extrabold uppercase tracking-wide text-neutral-900 shadow-[3px_3px_0_#111] nb-press disabled:opacity-60 sm:w-auto"
          >
            ✓ I ate this
          </SubmitButton>
        </form>
        <Link href={`/?d=${today}&add=${meal.slot}#intake`} className={secondaryAction}>Ate something else</Link>
        <Link
          href={`/week/swap?date=${meal.date}&slot=${meal.slot}&entry=${meal.id}&w=${mondayOf(meal.date)}`}
          className={secondaryAction}
        >
          Swap
        </Link>
      </div>
      {selection.late && (
        <p className="mt-3 text-xs font-semibold text-neutral-700">
          The dinner window closed at 22:30 — log it here if you ate late.
        </p>
      )}
    </section>
  );
}
