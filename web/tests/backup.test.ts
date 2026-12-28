import { strict as assert } from "node:assert";
import { test } from "node:test";
import { parseBackup } from "../src/backup.ts";
import { flattenCohortsToPatients } from "../src/db.ts";
import { syntheticDemo } from "../src/sample.ts";

test("a malformed backup is rejected before it can replace data", () => {
  assert.throws(() => parseBackup(JSON.stringify({ format: "patient-dispatch-planner", schemaVersion: 2, data: { teams: [{}], patients: [], settings: [] } })));
  assert.throws(() => parseBackup(JSON.stringify({ format: "patient-dispatch-planner", schemaVersion: 1, data: { teams: [{}], cohorts: [], settings: [], runs: [] } })));
});

test("a v2 backup round-trips teams, assigned/unassigned patients, incomplete entries, and birth-centre settings", () => {
  const data = {
    teams: [{
      id: "t1",
      name: "Équipe A",
      minPatients: null,
      maxPatients: 4,
      members: [
        { id: "m1", name: "Sage-femme 1", address: "Paris", travelMode: "DRIVE" as const },
        { id: "m2", name: "Sage-femme 2", address: "Paris" },
      ],
    }],
    patients: [
      { id: "p1", name: "Patiente 1", parity: "primiparous" as const, eligiblePec100: true, address: "Paris", expectedDeliveryDate: "2028-02-29", assignedTeamId: "t1" },
      { id: "p2", name: "", parity: "" as const, expectedDeliveryDate: "", assignedTeamId: null },
    ],
    settings: [{ id: "default" as const, birthCentre: { address: "12 rue Exemple, Paris" } }],
  };
  assert.deepEqual(parseBackup(JSON.stringify({ format: "patient-dispatch-planner", schemaVersion: 2, data })), data);
  assert.throws(() => parseBackup(JSON.stringify({
    format: "patient-dispatch-planner",
    schemaVersion: 2,
    data: {
      teams: [{ id: "t1", name: "Équipe A", minPatients: 1, maxPatients: 4, members: [{ id: "m1", name: "SF", travelMode: "WALK" }] }],
      patients: [],
      settings: [],
    },
  })));
});

test("a legacy v1 backup migrates cohorts into flat unassigned patients with derived dates", () => {
  const v1 = {
    format: "patient-dispatch-planner",
    schemaVersion: 1,
    data: {
      teams: [{ id: "t1", name: "Équipe", minPatients: 2, maxPatients: 5, members: [{ id: "m1", name: "SF1", address: "Paris" }] }],
      cohorts: [
        {
          id: "c1", expectedDeliveryMonth: "2027-04", expectedDeliveryHalf: 1, revision: 2,
          patients: [{ id: "p1", name: "Patiente 1", parity: "unknown", address: "Paris" }],
        },
        {
          id: "c2", expectedDeliveryMonth: "2027-04", expectedDeliveryHalf: 2, revision: 1,
          patients: [{ id: "p2", name: "Patiente 2", parity: "primiparous", eligiblePec100: true }],
        },
        {
          id: "c3", expectedDeliveryMonth: "2027-05", expectedDeliveryHalf: 2, periodStart: 17, periodEnd: 31, revision: 1,
          patients: [{ id: "p3", name: "Patiente 3", parity: "" }],
        },
      ],
      settings: [{ id: "default", birthCentre: { address: "12 rue Exemple, Paris" } }],
      runs: [],
    },
  };
  const imported = parseBackup(JSON.stringify(v1));
  assert.deepEqual(imported.teams, v1.data.teams);
  assert.deepEqual(imported.settings, v1.data.settings);
  assert.deepEqual(imported.patients, [
    { id: "p1", name: "Patiente 1", parity: "", address: "Paris", expectedDeliveryDate: "2027-04-01", assignedTeamId: null },
    { id: "p2", name: "Patiente 2", parity: "primiparous", eligiblePec100: true, expectedDeliveryDate: "2027-04-15", assignedTeamId: null },
    { id: "p3", name: "Patiente 3", parity: "", expectedDeliveryDate: "2027-05-17", assignedTeamId: null },
  ]);
});

test("v2 backups reject invalid patient delivery dates", () => {
  const withDate = (expectedDeliveryDate: string) => parseBackup(JSON.stringify({
    format: "patient-dispatch-planner",
    schemaVersion: 2,
    data: {
      teams: [],
      patients: [{ id: "p1", name: "Patiente", parity: "primiparous", expectedDeliveryDate, assignedTeamId: null }],
      settings: [],
    },
  }));
  assert.throws(() => withDate("2027-02-30"));
  assert.throws(() => withDate("2027-04"));
  assert.throws(() => withDate("not-a-date"));
});

test("v2 backups reject orphan or empty assignedTeamId references", () => {
  const parse = (assignedTeamId: string | null) => parseBackup(JSON.stringify({
    format: "patient-dispatch-planner",
    schemaVersion: 2,
    data: {
      teams: [{ id: "t1", name: "Équipe", minPatients: 2, maxPatients: 4, members: [] }],
      patients: [{ id: "p1", name: "Patiente", parity: "primiparous", expectedDeliveryDate: "2027-04-10", assignedTeamId }],
      settings: [],
    },
  }));
  assert.throws(() => parse("missing-team"), /Unknown assigned team/);
  assert.throws(() => parse(""));
  assert.equal(parse("t1").patients[0].assignedTeamId, "t1");
  assert.equal(parse(null).patients[0].assignedTeamId, null);
});

test("backups with duplicate IDs or unsupported versions are rejected", () => {
  assert.throws(() => parseBackup(JSON.stringify({
    format: "patient-dispatch-planner", schemaVersion: 2,
    data: { teams: [], patients: [], settings: [{ id: "default" }, { id: "default" }] },
  })), /Duplicate IDs/);
  assert.throws(() => parseBackup(JSON.stringify({
    format: "patient-dispatch-planner", schemaVersion: 2,
    data: {
      teams: [],
      patients: [
        { id: "p1", name: "A", parity: "", expectedDeliveryDate: "", assignedTeamId: null },
        { id: "p1", name: "B", parity: "", expectedDeliveryDate: "", assignedTeamId: null },
      ],
      settings: [],
    },
  })), /Duplicate IDs/);
  assert.throws(() => parseBackup(JSON.stringify({
    format: "patient-dispatch-planner", schemaVersion: 1,
    data: {
      teams: [], settings: [], runs: [],
      cohorts: [
        { id: "c1", expectedDeliveryMonth: "2027-04", expectedDeliveryHalf: 1, revision: 1, patients: [{ id: "p1", name: "A", parity: "" }] },
        { id: "c2", expectedDeliveryMonth: "2027-05", expectedDeliveryHalf: 1, revision: 1, patients: [{ id: "p1", name: "B", parity: "" }] },
      ],
    },
  })), /Duplicate IDs/);
  assert.throws(() => parseBackup(JSON.stringify({
    format: "patient-dispatch-planner", schemaVersion: 3,
    data: { teams: [], patients: [], settings: [] },
  })));
  assert.throws(() => parseBackup(JSON.stringify({
    format: "patient-dispatch-planner", schemaVersion: 0,
    data: { teams: [], patients: [], settings: [] },
  })));
});

test("v1 backups with overlapping or invalid cohort ranges are rejected before any import", () => {
  const cohort = { id: "c1", expectedDeliveryMonth: "2027-02", expectedDeliveryHalf: 1 as const, periodStart: 1, periodEnd: 28, revision: 1, patients: [] };
  const parse = (cohorts: unknown[]) => parseBackup(JSON.stringify({ format: "patient-dispatch-planner", schemaVersion: 1, data: { teams: [], settings: [], runs: [], cohorts } }));
  assert.throws(() => parse([cohort, { ...cohort, id: "c2", periodStart: 15 }]), /Overlapping/);
  assert.throws(() => parse([{ ...cohort, periodEnd: 31 }]), /Invalid cohort period/);
  assert.throws(() => parse([{ ...cohort, periodStart: 20, periodEnd: 10 }]), /Invalid cohort period/);
  assert.throws(() => parse([{ ...cohort, periodEnd: undefined }]), /Invalid cohort period/);
});

test("flattenCohortsToPatients defaults missing expectedDeliveryHalf and normalizes legacy parity", () => {
  const patients = flattenCohortsToPatients([
    { id: "c1", expectedDeliveryMonth: "2027-03", patients: [{ id: "p1", name: "A", parity: "unknown" }] },
    { id: "c2", expectedDeliveryMonth: "2027-03", expectedDeliveryHalf: 2, periodStart: 16, periodEnd: 31, patients: [{ id: "p2", name: "B", parity: "multiparous" }] },
  ]);
  assert.deepEqual(patients, [
    { id: "p1", name: "A", parity: "", expectedDeliveryDate: "2027-03-01", assignedTeamId: null },
    { id: "p2", name: "B", parity: "multiparous", expectedDeliveryDate: "2027-03-16", assignedTeamId: null },
  ]);
});

test("syntheticDemo seeds valid v2 assigned load across 2027 plus unassigned patients ready to dispatch", () => {
  const demo = syntheticDemo();
  const parsed = parseBackup(JSON.stringify({
    format: "patient-dispatch-planner",
    schemaVersion: 2,
    data: { teams: demo.teams, patients: demo.patients, settings: [demo.settings] },
  }));
  const assigned = parsed.patients.filter((patient) => patient.assignedTeamId !== null);
  const unassigned = parsed.patients.filter((patient) => patient.assignedTeamId === null);
  assert.ok(assigned.length >= 12);
  assert.ok(unassigned.length >= 4 && unassigned.length <= 6);
  assert.ok(new Set(assigned.map((patient) => patient.expectedDeliveryDate.slice(0, 7))).size >= 3);
  assert.ok(new Set(unassigned.map((patient) => patient.expectedDeliveryDate.slice(0, 7))).size >= 1);
  assert.ok(new Set(assigned.map((patient) => patient.assignedTeamId)).size === demo.teams.length);
});
