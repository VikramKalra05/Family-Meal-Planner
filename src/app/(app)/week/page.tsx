import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { requireFullProfile } from "@/lib/profile";
import { loadPlanData } from "@/lib/plan-data";
import { mondayOf, SLOT_KEYS } from "@/lib/planner";
import { formatIstDate, istDateISO } from "@/lib/date";
import { getGym } from "@/lib/gym/data";
import { applyCalorieAdjustment, calorieFloorFor, dayFuel } from "@/lib/gym/fuel";
import { weekdayIndex } from "@/lib/gym/types";
import { generateWeekAction, removeEntryAction, setEntryStatusAction } from "./actions";
import { SubmitButton } from "@/components/submit-button";

export const instant = false;

const SLOT_LABEL: Record<string, string> = {
  breakfast: "Breakfast",
  lunch: "Lunch",
  snack: "Snack",
  dinner: "Dinner · family",
};

interface CellEntry {
  id: string;
  recipeId: string;
  title: string;
  kcal: number | null;
  portion: number;
  status: string;
  memberName: string | null;
}

export default async function WeekPage({ searchParams }: PageProps<"/week">) {
  const { w, m } = await searchParams;
  const weekStart = mondayOf(typeof w === "string" && /^\d{4}-\d{2}-\d{2}$/.test(w) ? w : istDateISO());
  const prev = mondayOf(new Date(Date.parse(weekStart) - 7 * 86400000).toISOString());
  const next = mondayOf(new Date(Date.parse(weekStart) + 7 * 86400000).toISOString());

  const profile = await requireFullProfile();
  const supabase = await createClient();
  const planData = await loadPlanData(profile);
  const { members, recipesById } = planData;

  // One query: plan + its entries. The old two-step read added a full
  // Supabase round trip to every week view.
  const { data: planRow } = await supabase
    .from("weekly_plans")
    .select("id, plan_entries(id, entry_date, slot, member_id, recipe_id, servings_base, status, member_portions)")
    .eq("household_id", profile.household_id!)
    .eq("week_start", weekStart)
    .maybeSingle();

  const rows = ((planRow?.plan_entries ?? []) as unknown) as {
    id: string;
    entry_date: string;
    slot: string;
    member_id: string | null;
    recipe_id: string;
    servings_base: number;
    status: string;
    member_portions: Record<string, number> | null;
  }[];

  // View = whose personal meals are shown; dinner is always the family row.
  const viewMemberId =
    typeof m === "string" && members.some((mm) => mm.id === m) ? m : profile.id;
  const viewMember = members.find((mm) => mm.id === viewMemberId);
  const viewGym = await getGym(viewMemberId);

  const portionOf = (e: (typeof rows)[number]) =>
    e.member_portions?.[e.member_id ?? viewMemberId] ??
    (e.member_id ? Number(e.servings_base) : 1) ??
    1;

  function cellFor(date: string, slot: string): CellEntry | null {
    const e = rows.find(
      (r) =>
        r.entry_date === date &&
        r.slot === slot &&
        (slot === "dinner" ? r.member_id === null : r.member_id === viewMemberId),
    );
    if (!e) return null;
    const info = recipesById.get(e.recipe_id);
    return {
      id: e.id,
      recipeId: e.recipe_id,
      title: info?.title ?? "Recipe",
      kcal: info?.kcal != null ? Math.round(info.kcal * portionOf(e)) : null,
      portion: portionOf(e),
      status: e.status,
      memberName: e.member_id ? (members.find((mm) => mm.id === e.member_id)?.name ?? null) : null,
    };
  }

  const days = Array.from({ length: 7 }, (_, i) =>
    new Date(Date.parse(weekStart) + i * 86400000).toISOString().slice(0, 10),
  );
  const dayLabel = (d: string) =>
    formatIstDate(d, { weekday: "short", day: "numeric" });

  const hasPlan = !!planRow && rows.length > 0;
  const trainingDays = viewGym?.training_days ?? [];
  // `loadPlanData` already applied each member's adaptive offset.
  const floorKcal = viewMember?.floorKcal ?? calorieFloorFor(profile.sex);
  const baseTargets =
    viewMember?.targets ??
    (profile.targets_cache
      ? applyCalorieAdjustment(
          profile.targets_cache.targets,
          profile.calorie_adjustment_kcal ?? 0,
          floorKcal,
        )
      : null);
  const targetKcal = baseTargets?.kcal ?? null;
  const targetFor = (date: string): number | null =>
    baseTargets
      ? dayFuel(baseTargets, {
          isTrainingDay: trainingDays.includes(weekdayIndex(date)),
          trainingDaysPerWeek: trainingDays.length,
          floorKcal,
        }).kcal
      : null;
  const dayTotals = days.map((date) => {
    const total = SLOT_KEYS.reduce((sum, slot) => sum + (cellFor(date, slot)?.kcal ?? 0), 0);
    const target = targetFor(date);
    const gap = target && target > 0 ? Math.abs(total - target) / target : null;
    return { date, total, gap, target };
  });
  const worstGap = dayTotals.reduce((max, d) => Math.max(max, d.gap ?? 0), 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-extrabold uppercase tracking-tight">Week planner</h1>
          <p className="text-sm text-neutral-500">
            {formatIstDate(weekStart, { day: "numeric", month: "long", year: "numeric" })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link href={`/week?w=${prev}${viewMemberId !== profile.id ? `&m=${viewMemberId}` : ""}`} className="rounded-none border-2 border-neutral-900 bg-white px-3 py-2 text-xs font-extrabold uppercase tracking-wide shadow-[2px_2px_0_#111] transition-all hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-none">
            ← Prev
          </Link>
          <Link href={`/week?w=${next}${viewMemberId !== profile.id ? `&m=${viewMemberId}` : ""}`} className="rounded-none border-2 border-neutral-900 bg-white px-3 py-2 text-xs font-extrabold uppercase tracking-wide shadow-[2px_2px_0_#111] transition-all hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-none">
            Next →
          </Link>
          <Link
            href={`/shopping?w=${weekStart}`}
            className="rounded-none border-2 border-neutral-900 bg-white px-4 py-2 text-xs font-extrabold uppercase tracking-wide text-neutral-900 shadow-[3px_3px_0_#111] transition-all hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-[1px_1px_0_#111]"
          >
            🛒 Shopping
          </Link>
          <form action={generateWeekAction}>
            <input type="hidden" name="weekStart" value={weekStart} />
            <SubmitButton
              pendingText="◌ Generating…"
              className="rounded-none border-2 border-neutral-900 bg-emerald-400 px-4 py-2 text-xs font-extrabold uppercase tracking-wide text-neutral-900 shadow-[3px_3px_0_#111] transition-all hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-[1px_1px_0_#111] disabled:opacity-60"
              title={hasPlan ? "Discards the current plan and regenerates" : "Generate the week"}
            >
              ✨ {hasPlan ? "Regenerate" : "Generate week"}
            </SubmitButton>
          </form>
        </div>
      </div>

      {hasPlan && targetKcal && worstGap > 0.12 && (
        <div className="border-2 border-neutral-900 bg-amber-200 px-4 py-3 text-sm shadow-[3px_3px_0_#111]">
          <p className="font-extrabold uppercase tracking-wide">
            ⚠ This plan is off your daily target by up to {Math.round(worstGap * 100)}%
          </p>
          <p className="mt-0.5 text-xs text-neutral-700">
            Targets shift with training days — hit <span className="font-bold">Regenerate</span> to refit every
            day. Portions are scaled per member, so the whole day should land within a few percent.
          </p>
        </div>
      )}

      {hasPlan && members.length > 1 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[10px] font-extrabold uppercase tracking-widest text-neutral-400">Viewing</span>
          {members.map((mm) => (
            <Link
              key={mm.id}
              href={`/week?w=${weekStart}&m=${mm.id}`}
              aria-current={viewMemberId === mm.id ? "page" : undefined}
              className={`rounded-full border-2 border-neutral-900 px-3 py-1 text-xs font-bold shadow-[2px_2px_0_#111] transition-all ${
                viewMemberId === mm.id ? "bg-yellow-300 text-neutral-900" : "bg-white text-neutral-600 hover:bg-yellow-100"
              }`}
            >
              {mm.name}
              {mm.id === profile.id ? " (you)" : ""}
            </Link>
          ))}
        </div>
      )}

      {!hasPlan ? (
        <div className="rounded-none border-2 border-neutral-900 bg-white p-10 text-center shadow-[4px_4px_0_#111]">
          <p className="text-4xl">🗓️</p>
          <p className="mt-3 text-sm font-bold uppercase tracking-wide">No plan for this week yet</p>
          <p className="mx-auto mt-2 max-w-md text-sm text-neutral-500">
            The engine picks a variety of dishes per member and scales portions to hit each slot&apos;s
            kcal target — with one shared family dinner every day.
          </p>
        </div>
      ) : (
        <>
          {/* Mobile-first day-by-day cards — eliminates sideways panning on 360px phones */}
          <div className="space-y-4 md:hidden">
            {days.map((date) => {
              const summary = dayTotals.find((d) => d.date === date);
              const total = summary?.total ?? 0;
              const target = summary?.target ?? null;
              const gap = summary?.gap ?? null;
              const off = gap != null && gap > 0.12;
              const isTrain = trainingDays.includes(weekdayIndex(date));

              return (
                <section
                  key={date}
                  aria-label={dayLabel(date)}
                  className="rounded-none border-2 border-neutral-900 bg-white shadow-[4px_4px_0_#111]"
                >
                  <header className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-neutral-900 bg-yellow-300 px-3.5 py-2.5">
                    <div className="flex items-center gap-2">
                      <h2 className="text-sm font-extrabold uppercase tracking-wide text-neutral-900">
                        {dayLabel(date)}
                      </h2>
                      {isTrain && (
                        <span className="border border-neutral-900 bg-violet-200 px-1.5 py-0.5 text-[10px] font-extrabold uppercase text-neutral-900">
                          🏋️ training
                        </span>
                      )}
                    </div>
                    <div className={`px-2 py-0.5 text-xs font-extrabold ${off ? "border border-neutral-900 bg-red-200 text-red-900" : "text-neutral-900"}`}>
                      {total > 0 ? `${total} kcal` : "Empty"}
                      {target != null && total > 0 && (
                        <span className="ml-1 text-[10px] font-bold text-neutral-700">
                          / {target}
                        </span>
                      )}
                    </div>
                  </header>

                  <div className="divide-y-2 divide-dashed divide-neutral-200">
                    {SLOT_KEYS.map((slot) => {
                      const cell = cellFor(date, slot);
                      return (
                        <div key={date + slot} className="p-3">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <p className="text-[10px] font-extrabold uppercase tracking-widest text-neutral-600">
                                {SLOT_LABEL[slot]}
                              </p>
                              {cell ? (
                                <>
                                  <Link href={`/recipes/${cell.recipeId}`} className="mt-0.5 block text-sm font-bold leading-snug text-neutral-900 hover:underline">
                                    {cell.title}
                                  </Link>
                                  <p className="mt-0.5 text-xs text-neutral-600">
                                    {cell.kcal != null && <span className="font-bold text-neutral-800">{cell.kcal} kcal</span>}
                                    {cell.portion !== 1 && <span> · {cell.portion}× serving</span>}
                                    {cell.status !== "planned" && (
                                      <span className="ml-2 inline-block border border-neutral-900 bg-lime-300 px-1.5 py-0.5 text-[10px] font-extrabold uppercase text-neutral-900">
                                        {cell.status}
                                      </span>
                                    )}
                                  </p>
                                </>
                              ) : (
                                <p className="mt-0.5 text-xs text-neutral-500">Nothing planned</p>
                              )}
                            </div>

                            {cell && (
                              <WeekCellActions
                                cell={cell}
                                swapHref={`/week/swap?date=${date}&slot=${slot}&entry=${cell.id}&w=${weekStart}`}
                                swapLabel={`Swap ${SLOT_LABEL[slot]} on ${dayLabel(date)}`}
                                removeLabel={`Remove ${cell.title}`}
                                touchFriendly
                              />
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>

          {/* Desktop 7-day comparison matrix */}
          <div className="hidden overflow-x-auto rounded-none border-2 border-neutral-900 bg-white shadow-[5px_5px_0_#111] md:block">
            <table className="w-full min-w-[900px] border-collapse">
              <thead>
                <tr className="border-b-2 border-neutral-900 bg-yellow-300">
                  <th className="w-28 border-r-2 border-neutral-900 px-2 py-2 text-left text-[10px] font-extrabold uppercase tracking-widest">
                    {viewMember?.name ?? "Me"}
                  </th>
                  {days.map((d) => (
                    <th key={d} className="border-r-2 border-neutral-900 px-2 py-2.5 text-center text-sm font-extrabold uppercase tracking-wide text-neutral-900 last:border-r-0">
                      {dayLabel(d)}
                      {trainingDays.includes(weekdayIndex(d)) && (
                        <span className="mt-0.5 block text-[10px] font-extrabold normal-case tracking-normal text-violet-800">
                          🏋️ training
                        </span>
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {SLOT_KEYS.map((slot) => (
                  <tr key={slot} className="border-b-2 border-dashed border-neutral-200 last:border-b-0">
                    <th className="border-r-2 border-neutral-900 bg-neutral-50 px-2.5 py-2 text-left align-top text-xs font-extrabold uppercase tracking-widest text-neutral-600">
                      {SLOT_LABEL[slot]}
                    </th>
                    {days.map((date) => {
                      const cell = cellFor(date, slot);
                      return (
                        <td key={date + slot} className="border-r-2 border-dashed border-neutral-200 p-2 align-top last:border-r-0">
                          {cell ? (
                            <div className="space-y-1">
                              <Link href={`/recipes/${cell.recipeId}`} className="block text-sm font-bold leading-snug hover:underline">
                                {cell.title}
                              </Link>
                              <p className="text-xs text-neutral-600">
                                {cell.kcal != null && <span className="font-bold text-neutral-800">{cell.kcal} kcal</span>}
                                {cell.portion !== 1 && <span> · {cell.portion}×</span>}
                              </p>
                              {cell.status !== "planned" && (
                                <span className="inline-block rounded-full border-2 border-neutral-900 bg-lime-300 px-1.5 py-0.5 text-[10px] font-extrabold uppercase">
                                  {cell.status}
                                </span>
                              )}
                              <div className="pt-0.5">
                                <WeekCellActions
                                  cell={cell}
                                  swapHref={`/week/swap?date=${date}&slot=${slot}&entry=${cell.id}&w=${weekStart}`}
                                  swapLabel={`Swap ${cell.title}`}
                                  removeLabel="Remove"
                                />
                              </div>
                            </div>
                          ) : (
                            <span className="text-xs text-neutral-400">—</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
                {/* Day totals */}
                <tr className="border-t-2 border-neutral-900 bg-amber-50">
                  <th className="border-r-2 border-neutral-900 px-2.5 py-2 text-left text-xs font-extrabold uppercase tracking-widest text-neutral-600">
                    Day total
                  </th>
                  {dayTotals.map(({ date, total, gap, target }) => {
                    const off = gap != null && gap > 0.12;
                    return (
                      <td
                        key={date + "t"}
                        className={`border-r-2 border-dashed border-neutral-200 px-2 py-2.5 text-center last:border-r-0 ${
                          off ? "bg-red-100" : ""
                        }`}
                      >
                        <p className="text-sm font-extrabold">
                          {total > 0 ? `${total} kcal` : "—"}
                        </p>
                        {target != null && total > 0 && (
                          <p className={`text-[10px] font-bold uppercase tracking-wide ${off ? "text-red-800" : "text-neutral-600"}`}>
                            target {target}
                            {gap != null && (
                              <span className="ml-1">
                                ({total >= target ? "+" : "−"}
                                {Math.round(gap * 100)}%)
                              </span>
                            )}
                          </p>
                        )}
                      </td>
                    );
                  })}
                </tr>
              </tbody>
            </table>
          </div>
        </>
      )}

      {hasPlan && (
        <p className="text-[11px] text-neutral-600">
          Portions are scaled per person to hit each slot&apos;s kcal target (×0.5 = half a serving).
          Use ⇄ to swap a dish — the replacement is re-portioned automatically.
        </p>
      )}
    </div>
  );
}

function WeekCellActions({
  cell,
  swapHref,
  swapLabel,
  removeLabel,
  touchFriendly = false,
}: {
  cell: { id: string; status: string };
  swapHref: string;
  swapLabel: string;
  removeLabel: string;
  touchFriendly?: boolean;
}) {
  return (
    <div className={touchFriendly ? "flex shrink-0 items-center gap-1.5" : "flex items-center gap-1"}>
      <Link
        href={swapHref}
        aria-label={swapLabel}
        className={
          touchFriendly
            ? "inline-flex min-h-[36px] min-w-[44px] items-center justify-center rounded-none border-2 border-neutral-900 bg-white px-2 text-xs font-extrabold uppercase shadow-[2px_2px_0_#111] hover:bg-yellow-200"
            : "rounded-none border border-neutral-900 bg-white px-2 py-1 text-[10px] font-extrabold uppercase hover:bg-yellow-200"
        }
      >
        ⇄
      </Link>
      {cell.status !== "eaten" && (
        <form action={setEntryStatusAction}>
          <input type="hidden" name="entryId" value={cell.id} />
          <input type="hidden" name="status" value="eaten" />
          <SubmitButton
            pendingText="…"
            className={
              touchFriendly
                ? "inline-flex min-h-[36px] items-center justify-center rounded-none border-2 border-neutral-900 bg-lime-300 px-2.5 text-xs font-extrabold uppercase shadow-[2px_2px_0_#111] hover:bg-lime-400 disabled:opacity-60"
                : "rounded-none border border-neutral-900 bg-lime-300 px-2 py-1 text-[10px] font-extrabold uppercase hover:bg-lime-400 disabled:opacity-60"
            }
          >
            {touchFriendly ? "Ate" : "ate"}
          </SubmitButton>
        </form>
      )}
      <form action={removeEntryAction} className={touchFriendly ? "" : "ml-auto"}>
        <input type="hidden" name="entryId" value={cell.id} />
        <SubmitButton
          pendingText="…"
          ariaLabel={removeLabel}
          className={
            touchFriendly
              ? "inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-none border-2 border-neutral-900 bg-white text-xs font-extrabold text-neutral-600 hover:bg-red-100 hover:text-red-700 disabled:opacity-60"
              : "px-1.5 py-1 text-[10px] font-bold text-neutral-500 hover:text-red-700 disabled:opacity-60"
          }
        >
          ✕
        </SubmitButton>
      </form>
    </div>
  );
}
