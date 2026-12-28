import Dexie, { type Table } from "dexie";
import type { AppSettings, LocationFields, Parity, Patient, Team } from "./types.ts";

export interface LegacyCohortPatient extends LocationFields {
  id: string;
  name: string;
  parity: Parity | "" | "unknown";
  eligiblePec100?: boolean;
  expectedDeliveryDate?: string;
  assignedTeamId?: string | null;
}

export interface LegacyCohort {
  id: string;
  expectedDeliveryMonth: string;
  expectedDeliveryHalf?: 1 | 2 | 3 | 4;
  periodStart?: number;
  periodEnd?: number;
  patients: LegacyCohortPatient[];
}

export function legacyCohortPeriod(
  cohort: Pick<LegacyCohort, "expectedDeliveryMonth" | "expectedDeliveryHalf" | "periodStart" | "periodEnd">,
): { start: number; end: number } {
  const [year, month] = cohort.expectedDeliveryMonth.split("-").map(Number);
  const half = cohort.expectedDeliveryHalf ?? 1;
  return {
    start: cohort.periodStart ?? (half === 1 ? 1 : 15),
    end: cohort.periodEnd ?? (half === 1 ? 14 : new Date(year, month, 0).getDate()),
  };
}

export function flattenCohortsToPatients(cohorts: LegacyCohort[]): Patient[] {
  const patients: Patient[] = [];
  for (const cohort of cohorts) {
    const startDay = legacyCohortPeriod(cohort).start;
    const derivedDate = `${cohort.expectedDeliveryMonth}-${String(startDay).padStart(2, "0")}`;
    for (const patient of cohort.patients) {
      patients.push({
        ...patient,
        parity: patient.parity === "unknown" ? "" : patient.parity,
        expectedDeliveryDate: patient.expectedDeliveryDate || derivedDate,
        assignedTeamId: patient.assignedTeamId ?? null,
      });
    }
  }
  return patients;
}

class PlannerDatabase extends Dexie {
  teams!: Table<Team, string>;
  patients!: Table<Patient, string>;
  cohorts!: Table<LegacyCohort, string>;
  settings!: Table<AppSettings, string>;
  runs!: Table<unknown, string>;

  constructor() {
    super("patient-dispatch-planner");
    this.version(1).stores({
      teams: "id, name",
      cohorts: "id, expectedDeliveryMonth",
      settings: "id",
      runs: "id, cohortId, createdAt",
    });
    this.version(2)
      .stores({
        teams: "id, name",
        patients: "id, expectedDeliveryDate, assignedTeamId",
        cohorts: "id, expectedDeliveryMonth",
        settings: "id",
        runs: "id, cohortId, createdAt",
      })
      .upgrade(async (tx) => {
        const cohorts = await tx.table<LegacyCohort, string>("cohorts").toArray();
        const patients = flattenCohortsToPatients(cohorts);
        if (patients.length > 0) {
          await tx.table<Patient, string>("patients").bulkPut(patients);
        }
      });
  }
}

export const db = new PlannerDatabase();

export const emptySettings: AppSettings = {
  id: "default",
};
