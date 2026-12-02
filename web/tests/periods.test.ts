import { strict as assert } from "node:assert";
import { test } from "node:test";
import { repartitionMonth, splitMonth } from "../src/periods.ts";
import type { Cohort } from "../src/types.ts";

test("month splits cover leap February with consecutive balanced periods", () => {
  assert.deepEqual(splitMonth("2028-02", 4), [
    { start: 1, end: 8 }, { start: 9, end: 15 }, { start: 16, end: 22 }, { start: 23, end: 29 },
  ]);
});

test("increasing from one to four cohorts keeps complete patient records in the first cohort", () => {
  // given
  const existing: Cohort[] = [{
    id: "old", expectedDeliveryMonth: "2027-05", expectedDeliveryHalf: 1,
    periodStart: 1, periodEnd: 31, revision: 3,
    patients: [{ id: "p1", name: "Patiente", parity: "primiparous", eligiblePec100: true, address: "Paris", placeId: "place", selectedAddress: "Paris, France" }, { id: "p2", name: "", parity: "" }],
    teamOverrides: { t1: { enabled: false, maxPatients: 4, disabledMemberIds: ["m1"] } },
  }];
  let id = 0;
  // when
  const result = repartitionMonth("2027-05", 4, existing, () => `new-${++id}`);
  // then
  assert.deepEqual(result[0].patients, existing[0].patients);
  assert.deepEqual(result.slice(1).map((cohort) => cohort.patients), [[], [], []]);
  assert.deepEqual(result[0].teamOverrides, existing[0].teamOverrides);
  assert.deepEqual(existing[0].periodEnd, 31);
});

test("one to four cohorts cover each month without gaps or overlaps", () => {
  for (const [month, days] of [["2027-02", 28], ["2028-02", 29], ["2027-04", 30], ["2027-01", 31]] as const) {
    for (let count = 1; count <= 4; count++) {
      const periods = splitMonth(month, count);
      assert.equal(periods.length, count);
      assert.equal(periods[0].start, 1);
      assert.equal(periods.at(-1)?.end, days);
      const lengths = periods.map((period, index) => {
        if (index > 0) assert.equal(period.start, periods[index - 1].end + 1);
        return period.end - period.start + 1;
      });
      assert.ok(Math.max(...lengths) - Math.min(...lengths) <= 1);
    }
  }
});

test("decreasing from four to two cohorts moves removed cohorts' patients into the last remaining cohort", () => {
  // given
  const existing = splitMonth("2027-05", 4).map((period, index): Cohort => ({
    id: `c${index}`, expectedDeliveryMonth: "2027-05", expectedDeliveryHalf: (index + 1) as Cohort["expectedDeliveryHalf"],
    periodStart: period.start, periodEnd: period.end, revision: 1,
    patients: [{ id: `p${index}`, name: `Patiente ${index}`, parity: index % 2 ? "multiparous" : "", eligiblePec100: true }],
    teamOverrides: { t1: { maxPatients: index + 1 } },
  }));
  // when
  const result = repartitionMonth("2027-05", 2, [...existing].reverse(), () => "new");
  // then
  assert.deepEqual(result.map((cohort) => cohort.patients), [existing[0].patients, existing.slice(1).flatMap((cohort) => cohort.patients)]);
  assert.deepEqual(result.map((cohort) => cohort.teamOverrides), existing.slice(0, 2).map((cohort) => cohort.teamOverrides));
  assert.deepEqual(result.map((cohort) => [cohort.periodStart, cohort.periodEnd]), [[1, 16], [17, 31]]);
});

test("every cohort count change preserves each patient record exactly once", () => {
  for (let from = 1; from <= 4; from++) {
    // given
    const existing = splitMonth("2028-02", from).map((period, index): Cohort => ({
      id: `c${index}`, expectedDeliveryMonth: "2028-02", expectedDeliveryHalf: (index + 1) as Cohort["expectedDeliveryHalf"],
      periodStart: period.start, periodEnd: period.end, revision: 1,
      patients: [{ id: `p${index}`, name: "", parity: "" }],
    }));
    for (let to = 1; to <= 4; to++) {
      // when
      const result = repartitionMonth("2028-02", to, existing, () => "new");
      // then
      assert.equal(result.length, to);
      assert.deepEqual(result.flatMap((cohort) => cohort.patients), existing.flatMap((cohort) => cohort.patients));
    }
  }
});
