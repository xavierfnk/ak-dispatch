import { z } from "zod";
import { flattenCohortsToPatients, legacyCohortPeriod } from "./db.ts";
import { isValidIsoDate } from "./dispatch/scoring.ts";
import { calculateResponseSchema } from "./response.ts";
import type { AppSettings, Patient, Team } from "./types.ts";

export interface BackupData {
  teams: Team[];
  patients: Patient[];
  settings: AppSettings[];
}

const id = z.string().min(1);
const capacity = z.number().finite().nullable();
const travelMode = z.enum(["BICYCLE", "TRANSIT", "DRIVE"]);
const location = { address: z.string().optional(), placeId: z.string().optional(), selectedAddress: z.string().optional() };
const team = z.object({
  id, name: z.string(), minPatients: capacity, maxPatients: capacity,
  members: z.array(z.object({ id, name: z.string(), travelMode: travelMode.optional(), ...location })),
});
const settings = z.object({ id: z.literal("default"), birthCentre: z.object(location).optional() });
const patientV2 = z.object({
  id,
  name: z.string(),
  parity: z.enum(["", "primiparous", "multiparous"]),
  eligiblePec100: z.boolean().optional(),
  expectedDeliveryDate: z.string().refine((value) => value === "" || isValidIsoDate(value), "Invalid delivery date"),
  assignedTeamId: id.nullable(),
  ...location,
});
const cohortV1 = z.object({
  id, expectedDeliveryMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  expectedDeliveryHalf: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  periodStart: z.number().int().min(1).max(31).optional(), periodEnd: z.number().int().min(1).max(31).optional(),
  revision: z.number().int().nonnegative(),
  patients: z.array(z.object({ id, name: z.string(), parity: z.enum(["", "primiparous", "multiparous", "unknown"]), eligiblePec100: z.boolean().optional(), ...location })),
  teamOverrides: z.record(z.string(), z.object({ enabled: z.boolean().optional(), minPatients: capacity.optional(), maxPatients: capacity.optional(), disabledMemberIds: z.array(id).optional() })).optional(),
});
const runV1 = z.object({
  id, cohortId: id, cohortRevision: z.number().int().nonnegative(), createdAt: z.string(), inputKey: z.string(),
  patientNames: z.record(z.string(), z.string()), patientParities: z.record(z.string(), z.enum(["primiparous", "multiparous"])).optional(),
  patientPEC100: z.record(z.string(), z.boolean()).optional(), teamNames: z.record(z.string(), z.string()),
  teamMemberIds: z.record(z.string(), z.array(z.string())).optional(), memberNames: z.record(z.string(), z.string()),
  result: calculateResponseSchema.extend({ assignmentExplanations: calculateResponseSchema.shape.assignmentExplanations.default([]) })
    .refine((result) => result.routeLookup.provider !== "Google Routes API"),
});

const backupV1 = z.object({
  format: z.literal("patient-dispatch-planner"),
  schemaVersion: z.literal(1),
  data: z.object({ teams: z.array(team), cohorts: z.array(cohortV1), settings: z.array(settings), runs: z.array(runV1) }),
});
const backupV2 = z.object({
  format: z.literal("patient-dispatch-planner"),
  schemaVersion: z.literal(2),
  data: z.object({ teams: z.array(team), patients: z.array(patientV2), settings: z.array(settings) }),
});
const backup = z.discriminatedUnion("schemaVersion", [backupV1, backupV2]);

function assertUniqueIds(groups: ReadonlyArray<ReadonlyArray<{ id: string }>>) {
  for (const records of groups) {
    if (new Set(records.map((record) => record.id)).size !== records.length) throw new Error("Duplicate IDs");
  }
}

export function parseBackup(text: string): BackupData {
  const parsed = backup.parse(JSON.parse(text));
  if (parsed.schemaVersion === 2) {
    const { data } = parsed;
    assertUniqueIds([data.teams, data.patients, data.settings]);
    const teamIds = new Set(data.teams.map((item) => item.id));
    if (data.patients.some((patient) => patient.assignedTeamId !== null && !teamIds.has(patient.assignedTeamId))) {
      throw new Error("Unknown assigned team");
    }
    return data;
  }

  const { data } = parsed;
  assertUniqueIds([data.teams, data.cohorts, data.settings, data.runs]);
  const cohortIds = new Set(data.cohorts.map((item) => item.id));
  if (data.runs.some((item) => !cohortIds.has(item.cohortId))) throw new Error("Missing cohort");
  for (const [index, item] of data.cohorts.entries()) {
    const period = legacyCohortPeriod(item);
    const [year, month] = item.expectedDeliveryMonth.split("-").map(Number);
    if ((item.periodStart === undefined) !== (item.periodEnd === undefined)
      || period.start > period.end || period.end > new Date(year, month, 0).getDate()) throw new Error("Invalid cohort period");
    if (data.cohorts.slice(index + 1).some((other) => {
      if (other.expectedDeliveryMonth !== item.expectedDeliveryMonth) return false;
      const otherPeriod = legacyCohortPeriod(other);
      return period.start <= otherPeriod.end && otherPeriod.start <= period.end;
    })) throw new Error("Overlapping cohorts in backup");
  }
  const patients = flattenCohortsToPatients(data.cohorts);
  assertUniqueIds([patients]);
  return { teams: data.teams, patients, settings: data.settings };
}
