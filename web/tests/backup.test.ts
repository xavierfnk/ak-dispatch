import { strict as assert } from "node:assert";
import { test } from "node:test";
import { cohortImportConflicts, parseBackup, resolveCohortImport } from "../src/backup.ts";
import type { Cohort } from "../src/types.ts";

test("a malformed backup is rejected before it can replace data", () => {
  assert.throws(() => parseBackup(JSON.stringify({ format: "patient-dispatch-planner", schemaVersion: 1, data: { teams: [{}], cohorts: [], settings: [], runs: [] } })));
});

test("choosing the file's May cohorts replaces the local split instead of creating three overlapping cohorts", () => {
  // given
  const local: Cohort[] = [
    { id: "local-1", expectedDeliveryMonth: "2027-05", expectedDeliveryHalf: 1, periodStart: 1, periodEnd: 16, revision: 1, patients: [] },
    { id: "local-2", expectedDeliveryMonth: "2027-05", expectedDeliveryHalf: 2, periodStart: 17, periodEnd: 31, revision: 1, patients: [] },
  ];
  const data = { teams: [], settings: [], runs: [], cohorts: [{ ...local[0], id: "file-1", periodEnd: 31 }] };
  // when
  const resolved = resolveCohortImport(data, local, new Map([["2027-05", "file"]]));
  const merged = [...local.filter((cohort) => !resolved.removedCohortIds.includes(cohort.id)), ...resolved.data.cohorts];
  // then
  assert.deepEqual(merged, data.cohorts);
});

test("an exported backup preserves teams, cohorts and incomplete patient entries", () => {
  const data = {
    teams: [{ id: "t1", name: "Équipe", minPatients: null, maxPatients: 4, members: [{ id: "m1", name: "Sage-femme", address: "Paris" }] }],
    cohorts: [{ id: "c1", expectedDeliveryMonth: "2026-11", expectedDeliveryHalf: 1, revision: 2, patients: [{ id: "p1", name: "Patiente", parity: "" }], teamOverrides: { t1: { disabledMemberIds: ["m1"] } } }],
    settings: [{ id: "default" }], runs: [],
  };
  assert.deepEqual(parseBackup(JSON.stringify({ format: "patient-dispatch-planner", schemaVersion: 1, data })), data);
});

test("backups with duplicate IDs or unsupported versions are rejected", () => {
  const data = { teams: [], cohorts: [], settings: [{ id: "default" }, { id: "default" }], runs: [] };
  assert.throws(() => parseBackup(JSON.stringify({ format: "patient-dispatch-planner", schemaVersion: 1, data })));
  assert.throws(() => parseBackup(JSON.stringify({ format: "patient-dispatch-planner", schemaVersion: 2, data: { ...data, settings: [] } })));
});

test("a backup preserves the configured birth-centre location", () => {
  // given
  const data = { teams: [], cohorts: [], settings: [{ id: "default", birthCentre: { address: "12 rue Exemple, Paris" } }], runs: [] };
  // when
  const imported = parseBackup(JSON.stringify({ format: "patient-dispatch-planner", schemaVersion: 1, data }));
  // then
  assert.deepEqual(imported, data);
});

test("choosing local cohorts skips the conflicting month and its imported history but imports other months", () => {
  // given
  const may: Cohort = { id: "may", expectedDeliveryMonth: "2027-05", expectedDeliveryHalf: 1, periodStart: 1, periodEnd: 31, revision: 1, patients: [] };
  const june: Cohort = { ...may, id: "june", expectedDeliveryMonth: "2027-06", periodEnd: 30 };
  const run = (id: string, cohortId: string) => ({
    id, cohortId, cohortRevision: 1, createdAt: "2027-01-01", inputKey: "", patientNames: {}, teamNames: {}, memberNames: {},
    result: { requestId: id, resultStatus: "infeasible", assignments: [], teams: [], assignmentExplanations: [], scores: null,
      solver: { name: "test", status: "infeasible", runtimeMs: 0 },
      routeLookup: { provider: "none", routingPreference: "", lookedUpAt: "2027-01-01", elementCount: 0 },
      settings: { configuredWeights: { capacity: 1, geography: 1, parity: 1 }, effectiveWeights: { capacity: 1, geography: 1, parity: 1 }, referenceTravelTimeMinutes: 30 },
      candidateTravelCosts: [], unresolvedRoutes: [], issues: [] },
  });
  const data = parseBackup(JSON.stringify({ format: "patient-dispatch-planner", schemaVersion: 1, data: { teams: [], settings: [], cohorts: [may, june], runs: [run("r-may", may.id), run("r-june", june.id)] } }));
  const local = [{ ...may, id: "local-may", periodEnd: 16 }];
  // when
  const resolved = resolveCohortImport(data, local, new Map([["2027-05", "local"]]));
  // then
  assert.deepEqual(resolved.data.cohorts, [june]);
  assert.deepEqual(resolved.data.runs.map((item) => item.id), ["r-june"]);
  assert.deepEqual(resolved.removedCohortIds, []);
  assert.throws(() => resolveCohortImport(data, local, new Map()), /Unresolved/);
});

test("import conflicts include duplicate periods and legacy ranges but not identical IDs or adjacent cohorts", () => {
  // given
  const local: Cohort = { id: "local", expectedDeliveryMonth: "2027-05", expectedDeliveryHalf: 1, revision: 1, patients: [] };
  // when / then
  assert.deepEqual(cohortImportConflicts([local], [{ ...local, id: "file", periodStart: 1, periodEnd: 31 }]), ["2027-05"]);
  assert.deepEqual(cohortImportConflicts([local], [{ ...local, id: "file" }]), ["2027-05"]);
  assert.deepEqual(cohortImportConflicts([local], [local]), []);
  assert.deepEqual(cohortImportConflicts([local], [{ ...local, id: "later", expectedDeliveryHalf: 2 }]), []);
});

test("backups with overlapping or invalid cohort ranges are rejected before any import", () => {
  // given
  const cohort: Cohort = { id: "c1", expectedDeliveryMonth: "2027-02", expectedDeliveryHalf: 1, periodStart: 1, periodEnd: 28, revision: 1, patients: [] };
  const parse = (cohorts: Cohort[]) => parseBackup(JSON.stringify({ format: "patient-dispatch-planner", schemaVersion: 1, data: { teams: [], settings: [], runs: [], cohorts } }));
  // when / then
  assert.throws(() => parse([cohort, { ...cohort, id: "c2", periodStart: 15 }]), /Overlapping/);
  assert.throws(() => parse([{ ...cohort, periodEnd: 31 }]), /Invalid cohort period/);
  assert.throws(() => parse([{ ...cohort, periodStart: 20, periodEnd: 10 }]), /Invalid cohort period/);
  assert.throws(() => parse([{ ...cohort, periodEnd: undefined }]), /Invalid cohort period/);
});

test("different conflict choices apply independently by month and preserve unrelated local cohorts", () => {
  // given
  const may: Cohort = { id: "local-may", expectedDeliveryMonth: "2027-05", expectedDeliveryHalf: 1, periodStart: 1, periodEnd: 31, revision: 1, patients: [] };
  const june: Cohort = { ...may, id: "local-june", expectedDeliveryMonth: "2027-06", periodEnd: 30 };
  const july: Cohort = { ...may, id: "local-july", expectedDeliveryMonth: "2027-07" };
  const data = { teams: [], settings: [], runs: [], cohorts: [{ ...may, id: "file-may" }, { ...june, id: "file-june" }] };
  // when
  const resolved = resolveCohortImport(data, [may, june, july], new Map([["2027-05", "local"], ["2027-06", "file"]]));
  // then
  assert.deepEqual(resolved.data.cohorts, [data.cohorts[1]]);
  assert.deepEqual(resolved.removedCohortIds, [june.id]);
  assert.deepEqual(cohortImportConflicts([may, june, july], data.cohorts), ["2027-05", "2027-06"]);
});
