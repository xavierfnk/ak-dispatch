import { deliveryMonth, deliveryYear, isValidIsoDate } from "./dispatch/scoring.ts";
import type { Patient, Team } from "./types.ts";

export type StatsStatusFilter = "all" | "assigned" | "unassigned";
export type StatsParityFilter = "all" | "primiparous" | "multiparous" | "unset";
export type StatsPecFilter = "all" | "pec" | "non_pec";

export interface StatsFilters {
  year: number;
  startMonth: number;
  endMonth: number;
  teamId: string;
  status: StatsStatusFilter;
  parity: StatsParityFilter;
  pec: StatsPecFilter;
}

export interface MonthBucket {
  monthIndex: number;
  monthValue: string;
  count: number;
}

export interface TeamPeriodStats {
  teamId: string;
  teamName: string;
  assignedCount: number;
  primiparousCount: number;
  multiparousCount: number;
  pec100Count: number;
  monthlyCounts: number[];
  peakMonthCount: number;
  minPatients: number | null;
  maxPatients: number | null;
}

export interface PeriodStats {
  year: number;
  startMonth: number;
  endMonth: number;
  monthCount: number;
  matchingCount: number;
  assignedCount: number;
  unassignedCount: number;
  primiparousCount: number;
  multiparousCount: number;
  unsetParityCount: number;
  pec100Count: number;
  monthlyBuckets: MonthBucket[];
  monthlyCapacityMax: number | null;
  periodCapacityMax: number | null;
  teams: TeamPeriodStats[];
}

function clampMonth(month: number): number {
  return Math.max(1, Math.min(12, Math.trunc(month)));
}

function matchesPatientType(patient: Patient, filters: StatsFilters): boolean {
  if (filters.parity === "primiparous" && patient.parity !== "primiparous") return false;
  if (filters.parity === "multiparous" && patient.parity !== "multiparous") return false;
  if (filters.parity === "unset" && patient.parity !== "") return false;
  if (filters.pec === "pec" && !patient.eligiblePec100) return false;
  if (filters.pec === "non_pec" && patient.eligiblePec100) return false;
  return true;
}

export function computeStats(
  patients: Patient[],
  teams: Team[],
  filters: StatsFilters,
): PeriodStats {
  const yearKey = String(filters.year);
  const rawStart = clampMonth(filters.startMonth);
  const rawEnd = clampMonth(filters.endMonth);
  const startMonth = Math.min(rawStart, rawEnd);
  const endMonth = Math.max(rawStart, rawEnd);
  const monthCount = endMonth - startMonth + 1;

  const teamStatsById = new Map<string, TeamPeriodStats>();
  const teamStats: TeamPeriodStats[] = teams.map((team) => {
    const entry: TeamPeriodStats = {
      teamId: team.id,
      teamName: team.name,
      assignedCount: 0,
      primiparousCount: 0,
      multiparousCount: 0,
      pec100Count: 0,
      monthlyCounts: Array<number>(12).fill(0),
      peakMonthCount: 0,
      minPatients: team.minPatients,
      maxPatients: team.maxPatients,
    };
    teamStatsById.set(team.id, entry);
    return entry;
  });

  const monthlyCounts = Array<number>(12).fill(0);
  let matchingCount = 0;
  let assignedCount = 0;
  let unassignedCount = 0;
  let primiparousCount = 0;
  let multiparousCount = 0;
  let unsetParityCount = 0;
  let pec100Count = 0;

  for (const patient of patients) {
    if (!isValidIsoDate(patient.expectedDeliveryDate)) continue;
    if (deliveryYear(patient.expectedDeliveryDate) !== yearKey) continue;
    const monthNumber = Number(deliveryMonth(patient.expectedDeliveryDate).slice(5, 7));
    if (monthNumber < startMonth || monthNumber > endMonth) continue;
    if (!matchesPatientType(patient, filters)) continue;

    const monthIndex = monthNumber - 1;
    const teamEntry = patient.assignedTeamId ? teamStatsById.get(patient.assignedTeamId) : undefined;

    if (teamEntry && filters.status !== "unassigned") {
      teamEntry.assignedCount++;
      teamEntry.monthlyCounts[monthIndex]++;
      if (teamEntry.monthlyCounts[monthIndex] > teamEntry.peakMonthCount) {
        teamEntry.peakMonthCount = teamEntry.monthlyCounts[monthIndex];
      }
      if (patient.parity === "primiparous") teamEntry.primiparousCount++;
      else if (patient.parity === "multiparous") teamEntry.multiparousCount++;
      if (patient.eligiblePec100) teamEntry.pec100Count++;
    }

    if (filters.status === "assigned" && !teamEntry) continue;
    if (filters.status === "unassigned" && patient.assignedTeamId !== null) continue;
    if (filters.teamId && patient.assignedTeamId !== filters.teamId) continue;

    matchingCount++;
    monthlyCounts[monthIndex]++;
    if (teamEntry) assignedCount++;
    else if (patient.assignedTeamId === null) unassignedCount++;

    if (patient.parity === "primiparous") primiparousCount++;
    else if (patient.parity === "multiparous") multiparousCount++;
    else unsetParityCount++;
    if (patient.eligiblePec100) pec100Count++;
  }

  const scopedTeams = filters.teamId
    ? teamStats.filter((entry) => entry.teamId === filters.teamId)
    : teamStats;
  const hasCompleteCaps = filters.status !== "unassigned"
    && scopedTeams.length > 0
    && scopedTeams.every((entry) => entry.maxPatients !== null);
  const monthlyCapacityMax = hasCompleteCaps
    ? scopedTeams.reduce((sum, entry) => sum + (entry.maxPatients ?? 0), 0)
    : null;

  const monthlyBuckets: MonthBucket[] = [];
  for (let month = startMonth; month <= endMonth; month++) {
    monthlyBuckets.push({
      monthIndex: month - 1,
      monthValue: `${yearKey}-${String(month).padStart(2, "0")}`,
      count: monthlyCounts[month - 1],
    });
  }

  return {
    year: filters.year,
    startMonth,
    endMonth,
    monthCount,
    matchingCount,
    assignedCount,
    unassignedCount,
    primiparousCount,
    multiparousCount,
    unsetParityCount,
    pec100Count,
    monthlyBuckets,
    monthlyCapacityMax,
    periodCapacityMax: monthlyCapacityMax === null ? null : monthlyCapacityMax * monthCount,
    teams: teamStats,
  };
}
