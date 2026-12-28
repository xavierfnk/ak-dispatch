import { strict as assert } from "node:assert";
import { test } from "node:test";
import { calculateWithProvider } from "../src/dispatch/calculate.ts";
import { DispatchValidationError } from "../src/dispatch/errors.ts";
import { recalculateAfterMove } from "../src/dispatch/scoring.ts";
import type { RouteMatrix, RouteProvider } from "../src/dispatch/types.ts";
import type { CalculateRequest } from "../src/types.ts";

class TestProvider implements RouteProvider {
  calls = 0;
  readonly name: string;
  readonly routingPreference = "TEST";
  readonly routeModesPerPair: number;
  private readonly matrix: RouteMatrix;

  constructor(matrix: RouteMatrix, routeModes = 1, name = "test") {
    this.routeModesPerPair = routeModes;
    this.name = name;
    this.matrix = matrix;
  }

  async compute(): Promise<RouteMatrix> {
    this.calls++;
    return this.matrix;
  }
}

function baseRequest(): CalculateRequest {
  return {
    requestId: "request-token",
    patients: [],
    teams: [],
    settings: { weights: { capacity: 0.2, geography: 0.6, parity: 0.2 }, referenceTravelTimeMinutes: 30 },
  };
}

function patient(
  id: string,
  overrides: Partial<CalculateRequest["patients"][number]> = {},
): CalculateRequest["patients"][number] {
  return {
    id,
    expectedDeliveryDate: "2027-04-10",
    location: { address: "Paris" },
    parity: "primiparous",
    ...overrides,
  };
}

function matrixFor(request: CalculateRequest, costs: number[][]): RouteMatrix {
  const candidateCosts = request.teams.flatMap((team, teamIndex) =>
    request.patients.map((item, patientIndex) => ({
      patientId: item.id,
      teamId: team.id,
      meanSeconds: costs[teamIndex][patientIndex],
      memberSeconds: team.members.map((member) => ({
        memberId: member.id,
        seconds: Math.round(costs[teamIndex][patientIndex]),
        travelMode: "TEST",
      })),
    })),
  );
  return {
    elementCount: request.teams.reduce((sum, team) => sum + team.members.length * request.patients.length, 0),
    costs,
    candidateCosts,
    unresolvedRoutes: [],
  };
}

test("every member is used and capacity is respected", async () => {
  const request = baseRequest();
  request.patients = [patient("patient-token")];
  request.teams = [
    {
      id: "near",
      minPatients: 0,
      maxPatients: 1,
      members: [
        { id: "near-a", location: { address: "Paris" } },
        { id: "near-b", location: { address: "Paris" } },
      ],
    },
    { id: "far", minPatients: 0, maxPatients: 1, members: [{ id: "far-a", location: { address: "Lyon" } }] },
  ];
  const matrix: RouteMatrix = {
    elementCount: 3,
    costs: [[75], [600]],
    candidateCosts: [
      {
        patientId: "patient-token",
        teamId: "near",
        meanSeconds: 75,
        memberSeconds: [
          { memberId: "near-a", seconds: 60, travelMode: "TEST" },
          { memberId: "near-b", seconds: 90, travelMode: "TEST" },
        ],
      },
      {
        patientId: "patient-token",
        teamId: "far",
        meanSeconds: 600,
        memberSeconds: [{ memberId: "far-a", seconds: 600, travelMode: "TEST" }],
      },
    ],
    unresolvedRoutes: [],
  };

  const result = await calculateWithProvider(request, new TestProvider(matrix), 0);
  assert.equal(result.resultStatus, "optimal");
  assert.deepEqual(result.assignments, [{ patientId: "patient-token", teamId: "near" }]);
  assert.equal(result.candidateTravelCosts.length, 2);
  const nearCost = result.candidateTravelCosts[0];
  assert.equal(nearCost.teamId, "near");
  assert.equal(nearCost.meanSeconds, 75);
  assert.deepEqual(nearCost.memberSeconds.map((member) => member.seconds), [60, 90]);
  assert.equal(result.assignmentExplanations.length, 2);
  const explanation = result.assignmentExplanations.find((item) => item.teamId === "near");
  assert.ok(explanation);
  assert.equal(explanation.meanTravelSeconds, 75);
  assert.equal(explanation.closestMemberId, "near-a");
  assert.equal(explanation.closestMemberSeconds, 60);
  assert.equal(explanation.matchScore, 20);
  assert.equal(explanation.criteriaScores.geography, 100);
  assert.equal(explanation.criteriaScores.capacity, 0);
  assert.equal(explanation.criteriaScores.parity, 100);
  assert.equal(result.teams[0].assignedCount, 1);
  assert.equal(result.teams[1].assignedCount, 0);
});

test("capacity balance outranks travel and weights are fixed", async () => {
  const request = baseRequest();
  request.patients = [patient("p1"), patient("p2", { parity: "multiparous" })];
  request.teams = [
    { id: "near", minPatients: 0, maxPatients: 2, members: [{ id: "near-member", location: { address: "Paris" } }] },
    { id: "far", minPatients: 0, maxPatients: 2, members: [{ id: "far-member", location: { address: "Lyon" } }] },
  ];
  request.settings.weights = { capacity: 0, geography: 1, parity: 0 };

  const result = await calculateWithProvider(request, new TestProvider(matrixFor(request, [[60, 60], [60_000, 60_000]])), 0);
  assert.equal(result.teams[0].assignedCount, 1);
  assert.equal(result.teams[1].assignedCount, 1);
  assert.deepEqual(result.settings.configuredWeights, { capacity: 0.8, geography: 0.15, parity: 0.05 });
  assert.deepEqual(result.settings.effectiveWeights, { capacity: 0.8, geography: 0.15, parity: 0.05 });
});

test("monthly maxPatients cap infeasibility is explicit and skips the provider", async () => {
  const request = baseRequest();
  request.patients = [patient("p1"), patient("p2")];
  request.teams = [{
    id: "team-token",
    minPatients: 2,
    maxPatients: 3,
    existingMonthlyLoads: { "2027-04": 2 },
    members: [{ id: "member-token", location: { address: "Paris" } }],
  }];
  const provider = new TestProvider(matrixFor(request, [[0, 0]]));

  const result = await calculateWithProvider(request, provider, 0);
  assert.equal(result.resultStatus, "infeasible");
  assert.deepEqual(result.assignments, []);
  assert.ok(result.issues.length > 0);
  assert.equal(provider.calls, 0);
});

test("minPatients acts as soft priority so under-loaded teams are filled first", async () => {
  const request = baseRequest();
  request.patients = [patient("p1", { expectedDeliveryDate: "2027-04-12" })];
  request.teams = [
    {
      id: "already-at-min",
      minPatients: 3,
      maxPatients: 5,
      existingMonthlyLoads: { "2027-04": 3 },
      members: [{ id: "m1", location: { address: "Paris" } }],
    },
    {
      id: "below-min",
      minPatients: 3,
      maxPatients: 5,
      existingMonthlyLoads: { "2027-04": 1 },
      members: [{ id: "m2", location: { address: "Lyon" } }],
    },
  ];

  const result = await calculateWithProvider(request, new TestProvider(matrixFor(request, [[60], [6000]])), 0);
  assert.equal(result.resultStatus, "optimal");
  assert.deepEqual(result.assignments, [{ patientId: "p1", teamId: "below-min" }]);
});

test("target-year load breaks monthly ties across teams", async () => {
  const request = baseRequest();
  request.patients = [patient("p1", { expectedDeliveryDate: "2027-06-15" })];
  request.teams = [
    {
      id: "heavy-year",
      minPatients: 3,
      maxPatients: 5,
      existingMonthlyLoads: { "2027-06": 2 },
      existingYearlyLoads: { "2027": { assignedCount: 15 } },
      members: [{ id: "m1", location: { address: "Paris" } }],
    },
    {
      id: "light-year",
      minPatients: 3,
      maxPatients: 5,
      existingMonthlyLoads: { "2027-06": 2 },
      existingYearlyLoads: { "2027": { assignedCount: 8 } },
      members: [{ id: "m2", location: { address: "Paris" } }],
    },
  ];

  const result = await calculateWithProvider(request, new TestProvider(matrixFor(request, [[60], [600]])), 0);
  assert.equal(result.resultStatus, "optimal");
  assert.deepEqual(result.assignments, [{ patientId: "p1", teamId: "light-year" }]);
});

test("cross-year batches balance each patient against its own delivery year", async () => {
  const request = baseRequest();
  request.patients = [
    patient("p-2026", { expectedDeliveryDate: "2026-12-20" }),
    patient("p-2027", { expectedDeliveryDate: "2027-01-15" }),
  ];
  request.teams = [
    {
      id: "a",
      minPatients: 2,
      maxPatients: 4,
      existingYearlyLoads: { "2026": { assignedCount: 20 }, "2027": { assignedCount: 0 } },
      members: [{ id: "ma", location: { address: "Paris" } }],
    },
    {
      id: "b",
      minPatients: 2,
      maxPatients: 4,
      existingYearlyLoads: { "2026": { assignedCount: 10 }, "2027": { assignedCount: 5 } },
      members: [{ id: "mb", location: { address: "Paris" } }],
    },
  ];

  const result = await calculateWithProvider(request, new TestProvider(matrixFor(request, [[60, 60], [60, 60]])), 0);
  assert.equal(result.resultStatus, "optimal");
  const byPatient = new Map(result.assignments.map((item) => [item.patientId, item.teamId]));
  assert.equal(byPatient.get("p-2026"), "b");
  assert.equal(byPatient.get("p-2027"), "a");
});

test("invalid expected delivery dates are rejected", async () => {
  for (const badDate of ["2027-02-29", "2027-13-01", "2027-04", "invalid"]) {
    const request = baseRequest();
    request.patients = [patient("p1", { expectedDeliveryDate: badDate })];
    request.teams = [{ id: "a", minPatients: 0, maxPatients: 2, members: [{ id: "ma", location: { address: "Paris" } }] }];
    await assert.rejects(
      () => calculateWithProvider(request, new TestProvider(matrixFor(request, [[60]])), 0),
      DispatchValidationError,
    );
  }
});

test("leap day delivery date is accepted", async () => {
  const request = baseRequest();
  request.patients = [patient("p1", { expectedDeliveryDate: "2028-02-29" })];
  request.teams = [{ id: "a", minPatients: 0, maxPatients: 2, members: [{ id: "ma", location: { address: "Paris" } }] }];
  const result = await calculateWithProvider(request, new TestProvider(matrixFor(request, [[60]])), 0);
  assert.equal(result.resultStatus, "optimal");
});

test("PEC eligible patients are distributed equally", async () => {
  const request = baseRequest();
  request.patients = [
    patient("p1", { eligiblePec100: true }),
    patient("p2", { parity: "multiparous", eligiblePec100: true }),
    patient("p3", { eligiblePec100: true }),
  ];
  request.teams = [
    { id: "a", minPatients: 0, maxPatients: 3, members: [{ id: "ma", location: { address: "Paris" } }] },
    { id: "b", minPatients: 0, maxPatients: 3, members: [{ id: "mb", location: { address: "Paris" } }] },
    { id: "c", minPatients: 0, maxPatients: 3, members: [{ id: "mc", location: { address: "Paris" } }] },
  ];

  const result = await calculateWithProvider(request, new TestProvider(matrixFor(request, [[60, 60, 60], [60, 60, 60], [60, 60, 60]])), 0);
  const counts = new Map<string, number>();
  for (const assignment of result.assignments) counts.set(assignment.teamId, (counts.get(assignment.teamId) ?? 0) + 1);
  assert.equal(result.resultStatus, "optimal");
  assert.equal(counts.get("a"), 1);
  assert.equal(counts.get("b"), 1);
  assert.equal(counts.get("c"), 1);
});

test("existing manual PEC imbalance does not lock out future dispatches", async () => {
  const request = baseRequest();
  request.patients = [patient("p1", { eligiblePec100: true })];
  request.teams = [
    { id: "a", minPatients: 0, maxPatients: 3, existingYearlyLoads: { "2027": { assignedCount: 5, pec100Count: 5 } }, members: [{ id: "ma", location: { address: "Paris" } }] },
    { id: "b", minPatients: 0, maxPatients: 3, existingYearlyLoads: { "2027": { assignedCount: 5, pec100Count: 1 } }, members: [{ id: "mb", location: { address: "Paris" } }] },
    { id: "c", minPatients: 0, maxPatients: 3, existingYearlyLoads: { "2027": { assignedCount: 5, pec100Count: 1 } }, members: [{ id: "mc", location: { address: "Paris" } }] },
  ];

  const result = await calculateWithProvider(request, new TestProvider(matrixFor(request, [[10], [600], [600]])), 0);
  assert.equal(result.resultStatus, "optimal");
  assert.notEqual(result.assignments[0].teamId, "a");
});

test("PEC balance is infeasible when capacity prevents it", async () => {
  const request = baseRequest();
  request.patients = [
    patient("p1", { eligiblePec100: true }),
    patient("p2", { parity: "multiparous", eligiblePec100: true }),
  ];
  request.teams = [
    { id: "a", minPatients: 0, maxPatients: 2, members: [{ id: "ma", location: { address: "Paris" } }] },
    { id: "b", minPatients: 0, maxPatients: 0, members: [{ id: "mb", location: { address: "Paris" } }] },
  ];

  const result = await calculateWithProvider(request, new TestProvider(matrixFor(request, [[60, 60], [60, 60]])), 0);
  assert.equal(result.resultStatus, "infeasible");
  assert.deepEqual(result.assignments, []);
});

test("PEC remainder and non-eligible patients are allowed", async () => {
  const request = baseRequest();
  request.patients = [
    patient("p1", { eligiblePec100: true }),
    patient("p2", { parity: "multiparous", eligiblePec100: true }),
    patient("p3", { parity: "multiparous" }),
  ];
  request.teams = [
    { id: "a", minPatients: 0, maxPatients: 3, members: [{ id: "ma", location: { address: "Paris" } }] },
    { id: "b", minPatients: 0, maxPatients: 3, members: [{ id: "mb", location: { address: "Paris" } }] },
    { id: "c", minPatients: 0, maxPatients: 3, members: [{ id: "mc", location: { address: "Paris" } }] },
  ];

  const result = await calculateWithProvider(request, new TestProvider(matrixFor(request, [[60, 60, 60], [60, 60, 60], [60, 60, 60]])), 0);
  const eligibleTeams = new Set(result.assignments.filter((assignment) => assignment.patientId !== "p3").map((assignment) => assignment.teamId));
  assert.equal(result.resultStatus, "optimal");
  assert.equal(result.assignments.length, 3);
  assert.equal(eligibleTeams.size, 2);
});

test("conflicting PEC eligibility is infeasible", async () => {
  const request = baseRequest();
  request.patients = [
    patient("p1", { eligiblePec100: true, eligibleTeamIds: ["a"] }),
    patient("p2", { parity: "multiparous", eligiblePec100: true, eligibleTeamIds: ["a"] }),
  ];
  request.teams = [
    { id: "a", minPatients: 0, maxPatients: 2, members: [{ id: "ma", location: { address: "Paris" } }] },
    { id: "b", minPatients: 0, maxPatients: 2, members: [{ id: "mb", location: { address: "Paris" } }] },
  ];

  const result = await calculateWithProvider(request, new TestProvider(matrixFor(request, [[60, 60], [60, 60]])), 0);
  assert.equal(result.resultStatus, "infeasible");
  assert.deepEqual(result.assignments, []);
});

test("per-month overrides disable teams or midwives for that month only", async () => {
  const request = baseRequest();
  request.patients = [
    patient("p-apr", { expectedDeliveryDate: "2027-04-10" }),
    patient("p-may", { expectedDeliveryDate: "2027-05-10" }),
  ];
  request.teams = [
    {
      id: "a",
      minPatients: 0,
      maxPatients: 2,
      members: [
        { id: "a1", location: { address: "Paris" } },
        { id: "a2", location: { address: "Lyon" } },
      ],
      monthOverrides: {
        "2027-04": { enabled: false },
        "2027-05": { disabledMemberIds: ["a2"] },
      },
    },
    {
      id: "b",
      minPatients: 0,
      maxPatients: 2,
      members: [{ id: "b1", location: { address: "Paris" } }],
    },
  ];
  const matrix: RouteMatrix = {
    elementCount: 6,
    costs: [[500, 500], [300, 300]],
    candidateCosts: [
      {
        patientId: "p-apr", teamId: "a", meanSeconds: 500,
        memberSeconds: [{ memberId: "a1", seconds: 100 }, { memberId: "a2", seconds: 900 }],
      },
      {
        patientId: "p-may", teamId: "a", meanSeconds: 500,
        memberSeconds: [{ memberId: "a1", seconds: 100 }, { memberId: "a2", seconds: 900 }],
      },
      { patientId: "p-apr", teamId: "b", meanSeconds: 300, memberSeconds: [{ memberId: "b1", seconds: 300 }] },
      { patientId: "p-may", teamId: "b", meanSeconds: 300, memberSeconds: [{ memberId: "b1", seconds: 300 }] },
    ],
    unresolvedRoutes: [{ patientId: "p-may", teamId: "a", memberId: "a2", code: "route_not_found" }],
  };

  const result = await calculateWithProvider(request, new TestProvider(matrix), 0);
  assert.equal(result.resultStatus, "optimal");
  const byPatient = new Map(result.assignments.map((item) => [item.patientId, item.teamId]));
  assert.equal(byPatient.get("p-apr"), "b");
  assert.equal(byPatient.get("p-may"), "a");
  const mayCostA = result.candidateTravelCosts.find((item) => item.patientId === "p-may" && item.teamId === "a");
  assert.equal(mayCostA?.meanSeconds, 100);
});

test("eligibility restrictions can make the search infeasible", async () => {
  const request = baseRequest();
  request.patients = [
    patient("p1", { eligibleTeamIds: ["a"] }),
    patient("p2", { parity: "multiparous", eligibleTeamIds: ["a"] }),
  ];
  request.teams = [
    { id: "a", minPatients: 1, maxPatients: 1, members: [{ id: "ma", location: { address: "Paris" } }] },
    { id: "b", minPatients: 1, maxPatients: 1, members: [{ id: "mb", location: { address: "Paris" } }] },
  ];

  const result = await calculateWithProvider(request, new TestProvider(matrixFor(request, [[60, 60], [60, 60]])), 0);
  assert.equal(result.resultStatus, "infeasible");
  assert.ok(result.issues.length > 0);
});

test("unknown parity is rejected", async () => {
  const request = baseRequest();
  request.patients = [patient("p1", { parity: "unknown" as never })];
  request.teams = [{ id: "a", minPatients: 1, maxPatients: 1, members: [{ id: "ma", location: { address: "Paris" } }] }];
  await assert.rejects(
    () => calculateWithProvider(request, new TestProvider(matrixFor(request, [[60]])), 0),
    DispatchValidationError,
  );
});

test("unresolved required routes block assignment", async () => {
  const request = baseRequest();
  request.patients = [patient("p1", { parity: "multiparous" })];
  request.teams = [{ id: "a", minPatients: 1, maxPatients: 1, members: [{ id: "ma", location: { address: "Paris" } }] }];
  const matrix: RouteMatrix = {
    elementCount: 1,
    costs: [[0]],
    candidateCosts: [],
    unresolvedRoutes: [{ patientId: "p1", teamId: "a", memberId: "ma", code: "route_not_found" }],
  };

  const result = await calculateWithProvider(request, new TestProvider(matrix), 625);
  assert.equal(result.resultStatus, "needs_review");
  assert.equal(result.solver.status, "not_run");
  assert.deepEqual(result.assignments, []);
  assert.equal(result.scores, null);
});

test("the per-calculation route limit is checked before the provider call", async () => {
  const request = baseRequest();
  request.patients = [patient("p1"), patient("p2", { parity: "multiparous" })];
  request.teams = [{ id: "a", minPatients: 0, maxPatients: 2, members: [{ id: "ma", location: { address: "Paris" } }] }];
  const provider = new TestProvider(matrixFor(request, [[60, 60]]), 2, "Google Routes API");

  await assert.rejects(() => calculateWithProvider(request, provider, 3), DispatchValidationError);
  assert.equal(provider.calls, 0);
});

test("address and place ID locations are accepted", async () => {
  const request = baseRequest();
  request.patients = [patient("p1", { location: { address: "10 rue de Rivoli, Paris" } })];
  request.teams = [{ id: "a", minPatients: 1, maxPatients: 1, members: [{ id: "ma", location: { placeId: "ChIJsynthetic" } }] }];
  const provider = new TestProvider(matrixFor(request, [[600]]), 1, "Google Routes API");

  const result = await calculateWithProvider(request, provider, 625);
  assert.equal(provider.calls, 1);
  assert.equal(result.resultStatus, "optimal");
  assert.equal(result.assignments.length, 1);
});

test("birth-centre routes count towards the limit before contacting the provider", async () => {
  const request = baseRequest();
  request.patients = [patient("patient", { location: { address: "Patient home" }, eligiblePec100: false })];
  request.teams = [{ id: "team", minPatients: 0, maxPatients: 1, members: [{ id: "member", location: { address: "Member home" } }] }];
  request.settings.birthCentre = { address: "Birth centre" };
  const provider = new TestProvider(matrixFor(request, [[60]]), 2);
  await assert.rejects(() => calculateWithProvider(request, provider, 3), DispatchValidationError);
  assert.equal(provider.calls, 0);
  const result = await calculateWithProvider(request, provider, 4);
  assert.equal(result.resultStatus, "optimal");
});

test("invalid birth-centre locations are rejected before contacting the provider", async () => {
  for (const location of [{ address: " " }, { address: "Paris", placeId: "centre-place" }, { address: "x".repeat(501) }]) {
    const request = baseRequest();
    request.settings.birthCentre = location;
    const provider = new TestProvider(matrixFor(request, []));
    await assert.rejects(() => calculateWithProvider(request, provider, 625), DispatchValidationError);
    assert.equal(provider.calls, 0);
  }
});

test("30 mixed-date patients across 3 months and 4 teams solve within budget", async () => {
  const request = baseRequest();
  const months = ["2027-04", "2027-05", "2027-06"];
  request.patients = Array.from({ length: 30 }, (_, index) => patient(`p${index}`, {
    expectedDeliveryDate: `${months[index % 3]}-${String((index % 25) + 1).padStart(2, "0")}`,
    parity: index % 2 === 0 ? "primiparous" : "multiparous",
    eligiblePec100: index % 5 === 0,
  }));
  request.teams = Array.from({ length: 4 }, (_, t) => ({
    id: `t${t}`,
    minPatients: 3,
    maxPatients: 5,
    existingMonthlyLoads: { "2027-04": t % 2, "2027-05": (t + 1) % 2, "2027-06": 1 },
    existingYearlyLoads: { "2027": { assignedCount: 10 + t * 2, primiparousCount: 5 + t, multiparousCount: 5 + t, pec100Count: t % 2 } },
    members: [{ id: `m${t}`, location: { address: "Paris" } }],
  }));
  const costs = request.teams.map((_, t) => request.patients.map((_, p) => 300 + ((t * 7 + p * 13) % 10) * 60));

  const result = await calculateWithProvider(request, new TestProvider(matrixFor(request, costs)), 0);
  assert.ok(result.resultStatus === "optimal" || result.resultStatus === "feasible");
  assert.equal(result.assignments.length, 30);
});

test("invalid member travel mode is rejected before contacting the provider", async () => {
  const request = baseRequest();
  request.patients = [patient("p1")];
  request.teams = [{
    id: "a",
    minPatients: 0,
    maxPatients: 1,
    members: [{ id: "ma", location: { address: "Paris" }, travelMode: "WALK" as never }],
  }];
  const provider = new TestProvider(matrixFor(request, [[60]]));
  await assert.rejects(() => calculateWithProvider(request, provider, 625), DispatchValidationError);
  assert.equal(provider.calls, 0);
});

test("recalculateAfterMove updates monthlyLoads and yearlyLoads when patient metadata is provided", async () => {
  const request = baseRequest();
  request.patients = [
    patient("p1", { expectedDeliveryDate: "2027-04-10", parity: "primiparous", eligiblePec100: true }),
    patient("p2", { expectedDeliveryDate: "2027-05-12", parity: "multiparous", eligiblePec100: false }),
  ];
  request.teams = [
    {
      id: "t1",
      minPatients: 0,
      maxPatients: 3,
      existingMonthlyLoads: { "2027-04": 1 },
      existingYearlyLoads: { "2027": { assignedCount: 4, primiparousCount: 2, multiparousCount: 2, pec100Count: 1 } },
      members: [{ id: "m1", location: { address: "Paris" } }],
    },
    {
      id: "t2",
      minPatients: 0,
      maxPatients: 3,
      existingMonthlyLoads: { "2027-04": 0 },
      existingYearlyLoads: { "2027": { assignedCount: 3, primiparousCount: 1, multiparousCount: 2, pec100Count: 0 } },
      members: [{ id: "m2", location: { address: "Paris" } }],
    },
  ];
  const initial = await calculateWithProvider(request, new TestProvider(matrixFor(request, [[60, 600], [600, 60]])), 625);
  assert.equal(initial.resultStatus, "optimal");
  const p1Initial = initial.assignments.find((a) => a.patientId === "p1")!.teamId;
  const targetTeamId = p1Initial === "t1" ? "t2" : "t1";
  const moved = recalculateAfterMove(
    initial,
    { p1: "primiparous", p2: "multiparous" },
    initial.assignments.map((a) => a.patientId === "p1" ? { ...a, teamId: targetTeamId } : a),
    true,
    { dates: { p1: "2027-04-10", p2: "2027-05-12" }, pec100: { p1: true, p2: false } },
  );
  const oldSummary = moved.teams.find((t) => t.teamId === p1Initial)!;
  const newSummary = moved.teams.find((t) => t.teamId === targetTeamId)!;
  assert.equal(oldSummary.monthlyLoads?.find((m) => m.month === "2027-04")?.assignedCount, 0);
  assert.equal(newSummary.monthlyLoads?.find((m) => m.month === "2027-04")?.assignedCount, 1);
  assert.equal(moved.solver.status, "coordinator_adjusted");
  const origTargetYear = initial.teams.find((t) => t.teamId === targetTeamId)!.yearlyLoads![0];
  const nextTargetYear = newSummary.yearlyLoads![0];
  assert.equal(nextTargetYear.assignedCount, origTargetYear.assignedCount + 1);
  assert.equal(nextTargetYear.primiparousCount, origTargetYear.primiparousCount + 1);
  assert.equal(nextTargetYear.pec100Count, origTargetYear.pec100Count + 1);
});
