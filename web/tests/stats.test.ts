import test from "node:test";
import assert from "node:assert/strict";
import { computeStats, type StatsFilters } from "../src/stats.ts";
import { syntheticDemo } from "../src/sample.ts";

const defaultFilters = (overrides: Partial<StatsFilters> = {}): StatsFilters => ({
  year: 2027,
  startMonth: 1,
  endMonth: 12,
  teamId: "",
  status: "all",
  parity: "all",
  pec: "all",
  ...overrides,
});

test("computeStats aggregates full-year totals, parity, PEC 100%, and capacities across all teams", () => {
  const demo = syntheticDemo();
  const stats = computeStats(demo.patients, demo.teams, defaultFilters());
  const expectedMonthlyMax = demo.teams.reduce((sum, team) => sum + (team.maxPatients ?? 0), 0);

  assert.equal(stats.assignedCount, 18);
  assert.equal(stats.unassignedCount, 6);
  assert.equal(stats.matchingCount, 24);
  assert.equal(stats.monthlyCapacityMax, expectedMonthlyMax);
  assert.equal(stats.periodCapacityMax, expectedMonthlyMax * 12);
  assert.equal(stats.monthlyBuckets.length, 12);
  assert.equal(stats.monthlyBuckets.reduce((sum, bucket) => sum + bucket.count, 0), 24);
});

test("computeStats filters by month range, team, status, parity, and PEC 100%", () => {
  const demo = syntheticDemo();
  const teamA = demo.teams[0];

  const q1 = computeStats(demo.patients, demo.teams, defaultFilters({ startMonth: 1, endMonth: 3, status: "assigned" }));
  assert.equal(q1.monthCount, 3);
  assert.equal(q1.monthlyBuckets.length, 3);
  assert.equal(q1.assignedCount, 14);
  assert.equal(q1.unassignedCount, 0);
  assert.equal(q1.periodCapacityMax, (q1.monthlyCapacityMax ?? 0) * 3);

  const teamAPrimiPec = computeStats(
    demo.patients,
    demo.teams,
    defaultFilters({ teamId: teamA.id, status: "assigned", parity: "primiparous", pec: "pec" }),
  );
  const expected = demo.patients.filter(
    (p) => p.assignedTeamId === teamA.id && p.parity === "primiparous" && p.eligiblePec100,
  ).length;
  assert.equal(teamAPrimiPec.matchingCount, expected);
  assert.equal(teamAPrimiPec.monthlyCapacityMax, teamA.maxPatients);

  const unassignedOnly = computeStats(demo.patients, demo.teams, defaultFilters({ status: "unassigned" }));
  assert.equal(unassignedOnly.matchingCount, 6);
  assert.equal(unassignedOnly.assignedCount, 0);
  assert.equal(unassignedOnly.unassignedCount, 6);
  assert.equal(unassignedOnly.monthlyCapacityMax, null);
});

test("computeStats normalizes reversed month bounds and handles empty years or missing caps", () => {
  const demo = syntheticDemo();
  const teams = demo.teams.map((team, index) => index === 0 ? { ...team, maxPatients: null } : team);
  const stats = computeStats(demo.patients, teams, defaultFilters({ year: 2026, startMonth: 6, endMonth: 4 }));

  assert.equal(stats.startMonth, 4);
  assert.equal(stats.endMonth, 6);
  assert.equal(stats.monthCount, 3);
  assert.equal(stats.matchingCount, 0);
  assert.equal(stats.monthlyCapacityMax, null);
  assert.equal(stats.periodCapacityMax, null);
});
