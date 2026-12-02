import type { Cohort } from "./types.ts";

export function splitMonth(month: string, count: number): Array<{ start: number; end: number }> {
  const [year, monthNumber] = month.split("-").map(Number);
  const days = new Date(year, monthNumber, 0).getDate();
  let start = 1;
  return Array.from({ length: count }, (_, index) => {
    const end = start + Math.floor(days / count) + Number(index < days % count) - 1;
    const period = { start, end };
    start = end + 1;
    return period;
  });
}

export function repartitionMonth(month: string, count: number, existing: Cohort[], newId: () => string): Cohort[] {
  const ordered = [...existing].sort((a, b) => cohortPeriod(a).start - cohortPeriod(b).start);
  const cohorts = splitMonth(month, count).map((period, index): Cohort => ({
    id: newId(), expectedDeliveryMonth: month, expectedDeliveryHalf: (index + 1) as Cohort["expectedDeliveryHalf"],
    periodStart: period.start, periodEnd: period.end, revision: 1, patients: [],
    ...(ordered[index]?.teamOverrides ? { teamOverrides: structuredClone(ordered[index].teamOverrides) } : {}),
  }));
  // shortcut: patients have no delivery day; keep cohort order until individual dates are available.
  ordered.forEach((cohort, index) => cohorts[Math.min(index, count - 1)].patients.push(...cohort.patients));
  return cohorts;
}

export function cohortPeriod(cohort: Cohort): { start: number; end: number } {
  const [year, month] = cohort.expectedDeliveryMonth.split("-").map(Number);
  return {
    start: cohort.periodStart ?? (cohort.expectedDeliveryHalf === 1 ? 1 : 15),
    end: cohort.periodEnd ?? (cohort.expectedDeliveryHalf === 1 ? 14 : new Date(year, month, 0).getDate()),
  };
}

export function cohortsOverlap(a: Cohort, b: Cohort): boolean {
  return a.expectedDeliveryMonth === b.expectedDeliveryMonth
    && cohortPeriod(a).start <= cohortPeriod(b).end && cohortPeriod(b).start <= cohortPeriod(a).end;
}
