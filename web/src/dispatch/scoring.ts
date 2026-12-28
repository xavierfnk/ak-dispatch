import type { CalculateResponse } from "../response";
import type { CalculateRequest, MonthTeamOverride, Parity } from "../types";
import type { AssignmentExplanation, CandidateTravelCost, Scores, TeamSummary, Weights } from "./types";
import { contains } from "./utils.ts";

const isoDatePattern = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export function isValidIsoDate(value: string): boolean {
  if (!isoDatePattern.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

export function deliveryMonth(date: string): string {
  return date.slice(0, 7);
}

export function deliveryYear(date: string): string {
  return date.slice(0, 4);
}

export function monthTeamConfig(
  team: CalculateRequest["teams"][number],
  month: string,
): { enabled: boolean; minPatients: number; maxPatients: number; disabledMemberIds: string[] } {
  const override: MonthTeamOverride | undefined = team.monthOverrides?.[month];
  return {
    enabled: override?.enabled !== false,
    minPatients: override?.minPatients ?? team.minPatients,
    maxPatients: override?.maxPatients ?? team.maxPatients,
    disabledMemberIds: override?.disabledMemberIds ?? [],
  };
}

export function monthlyTeamCapacityCost(load: number, min: number, max: number): number {
  const shortfall = Math.max(0, min - load);
  const width = max - min;
  const deviation = width > 0 ? Math.abs(2 * load - min - max) / width : Math.abs(load - min);
  return shortfall * shortfall + deviation;
}

export function pecBoundsForYear(existingCounts: number[], newPecCount: number): Array<{ min: number; max: number }> {
  if (newPecCount <= 0 || existingCounts.length === 0) {
    return existingCounts.map((count) => ({ min: count, max: count }));
  }
  let level = Math.min(...existingCounts);
  let capacityAtLevel = 0;
  while (capacityAtLevel < newPecCount) {
    level++;
    capacityAtLevel = existingCounts.reduce((sum, count) => sum + Math.max(0, level - count), 0);
  }
  const exactFill = capacityAtLevel === newPecCount;
  return existingCounts.map((count) => {
    if (count >= level) return { min: count, max: count };
    return { min: exactFill ? level : Math.max(count, level - 1), max: level };
  });
}

export function annualTargetShares(teams: CalculateRequest["teams"]): number[] {
  if (teams.length === 0) return [];
  const raw = teams.map((team) => (team.minPatients + team.maxPatients) / 2);
  const total = raw.reduce((sum, value) => sum + value, 0);
  if (total <= 0) return teams.map(() => 1 / teams.length);
  return raw.map((value) => value / total);
}

export function parityTotals(
  patients: CalculateRequest["patients"],
  teams: CalculateRequest["teams"] = [],
): { known: number; primiparous: number } {
  let known = 0;
  let primiparous = 0;
  const years = new Set<string>();
  for (const patient of patients) {
    years.add(deliveryYear(patient.expectedDeliveryDate));
    if (patient.parity === "primiparous") {
      known++;
      primiparous++;
    } else if (patient.parity === "multiparous") {
      known++;
    }
  }
  for (const year of years) {
    for (const team of teams) {
      const existing = team.existingYearlyLoads?.[year];
      if (!existing) continue;
      const existingPrim = existing.primiparousCount ?? 0;
      const existingMulti = existing.multiparousCount ?? 0;
      primiparous += existingPrim;
      known += existingPrim + existingMulti;
    }
  }
  return { known, primiparous };
}

export function summarize(
  request: CalculateRequest,
  assignment: number[],
  costs: number[][],
  weights: Weights,
): { scores: Scores; teams: TeamSummary[] } {
  const teamCount = request.teams.length;
  const months = [...new Set(request.patients.map((patient) => deliveryMonth(patient.expectedDeliveryDate)))].sort();
  const years = [...new Set(request.patients.map((patient) => deliveryYear(patient.expectedDeliveryDate)))].sort();
  const monthIndexByKey = new Map(months.map((month, index) => [month, index]));
  const yearIndexByKey = new Map(years.map((year, index) => [year, index]));

  const batchLoads = new Array<number>(teamCount).fill(0);
  const batchPrim = new Array<number>(teamCount).fill(0);
  const batchMulti = new Array<number>(teamCount).fill(0);
  const newMonthLoads = Array.from({ length: teamCount }, () => new Array<number>(months.length).fill(0));
  const newYearLoads = Array.from({ length: teamCount }, () => new Array<number>(years.length).fill(0));
  const newYearPrim = Array.from({ length: teamCount }, () => new Array<number>(years.length).fill(0));
  const newYearMulti = Array.from({ length: teamCount }, () => new Array<number>(years.length).fill(0));
  const newYearPec = Array.from({ length: teamCount }, () => new Array<number>(years.length).fill(0));

  let totalTravel = 0;
  assignment.forEach((teamIndex, patientIndex) => {
    const patient = request.patients[patientIndex];
    const mIdx = monthIndexByKey.get(deliveryMonth(patient.expectedDeliveryDate))!;
    const yIdx = yearIndexByKey.get(deliveryYear(patient.expectedDeliveryDate))!;
    batchLoads[teamIndex]++;
    newMonthLoads[teamIndex][mIdx]++;
    newYearLoads[teamIndex][yIdx]++;
    totalTravel += costs[teamIndex][patientIndex];
    if (patient.parity === "primiparous") {
      batchPrim[teamIndex]++;
      newYearPrim[teamIndex][yIdx]++;
    } else if (patient.parity === "multiparous") {
      batchMulti[teamIndex]++;
      newYearMulti[teamIndex][yIdx]++;
    }
    if (patient.eligiblePec100) newYearPec[teamIndex][yIdx]++;
  });

  let monthlyScoreSum = 0;
  let activeMonthCells = 0;
  for (let mIdx = 0; mIdx < months.length; mIdx++) {
    const month = months[mIdx];
    for (let tIdx = 0; tIdx < teamCount; tIdx++) {
      const team = request.teams[tIdx];
      const config = monthTeamConfig(team, month);
      if (!config.enabled) continue;
      const existing = team.existingMonthlyLoads?.[month] ?? 0;
      monthlyScoreSum += monthlyTeamCapacityCost(existing + newMonthLoads[tIdx][mIdx], config.minPatients, config.maxPatients);
      activeMonthCells++;
    }
  }
  const monthlyAvg = activeMonthCells > 0 ? monthlyScoreSum / activeMonthCells : 0;

  const shares = annualTargetShares(request.teams);
  let yearlyScoreSum = 0;
  for (let yIdx = 0; yIdx < years.length; yIdx++) {
    const year = years[yIdx];
    let totalYearLoad = 0;
    const yearTotals = request.teams.map((team, tIdx) => {
      const total = (team.existingYearlyLoads?.[year]?.assignedCount ?? 0) + newYearLoads[tIdx][yIdx];
      totalYearLoad += total;
      return total;
    });
    if (totalYearLoad > 0) {
      let dev = 0;
      for (let tIdx = 0; tIdx < teamCount; tIdx++) {
        dev += Math.abs(yearTotals[tIdx] - totalYearLoad * shares[tIdx]);
      }
      yearlyScoreSum += dev / totalYearLoad;
    }
  }
  const yearlyAvg = years.length > 0 ? yearlyScoreSum / years.length : 0;
  const capacityScore = months.length > 0 ? monthlyAvg + 0.5 * yearlyAvg : 0;

  const geographyScore = assignment.length > 0
    ? totalTravel / (assignment.length * request.settings.referenceTravelTimeMinutes * 60)
    : 0;

  let parityScoreSum = 0;
  let parityYearCount = 0;
  for (let yIdx = 0; yIdx < years.length; yIdx++) {
    const year = years[yIdx];
    let yearKnown = 0;
    let yearPrim = 0;
    const teamKnown = new Array<number>(teamCount).fill(0);
    const teamPrim = new Array<number>(teamCount).fill(0);
    for (let tIdx = 0; tIdx < teamCount; tIdx++) {
      const existing = request.teams[tIdx].existingYearlyLoads?.[year];
      teamPrim[tIdx] = (existing?.primiparousCount ?? 0) + newYearPrim[tIdx][yIdx];
      const multi = (existing?.multiparousCount ?? 0) + newYearMulti[tIdx][yIdx];
      teamKnown[tIdx] = teamPrim[tIdx] + multi;
      yearPrim += teamPrim[tIdx];
      yearKnown += teamKnown[tIdx];
    }
    if (yearKnown > 0) {
      let deviation = 0;
      for (let tIdx = 0; tIdx < teamCount; tIdx++) {
        deviation += Math.abs(yearKnown * teamPrim[tIdx] - yearPrim * teamKnown[tIdx]);
      }
      parityScoreSum += deviation / (yearKnown * yearKnown);
      parityYearCount++;
    }
  }
  const parityScore = parityYearCount > 0 ? parityScoreSum / parityYearCount : null;

  let total = weights.capacity * capacityScore + weights.geography * geographyScore;
  if (parityScore !== null) total += weights.parity * parityScore;
  const scores: Scores = { capacity: capacityScore, geography: geographyScore, parity: parityScore, total };

  const totalKnown = batchPrim.reduce((s, c) => s + c, 0) + batchMulti.reduce((s, c) => s + c, 0);
  const totalPrim = batchPrim.reduce((s, c) => s + c, 0);
  const batchRatio = totalKnown > 0 ? totalPrim / totalKnown : null;

  const teamSummaries = request.teams.map((team, tIdx): TeamSummary => {
    const teamKnown = batchPrim[tIdx] + batchMulti[tIdx];
    return {
      teamId: team.id,
      assignedCount: batchLoads[tIdx],
      minPatients: team.minPatients,
      maxPatients: team.maxPatients,
      primiparousCount: batchPrim[tIdx],
      multiparousCount: batchMulti[tIdx],
      knownParityRatio: teamKnown > 0 ? batchPrim[tIdx] / teamKnown : null,
      batchTargetPrimiparousRatio: batchRatio,
      mixDeviation: teamKnown > 0 && batchRatio !== null ? Math.abs(batchPrim[tIdx] - batchRatio * teamKnown) : null,
      monthlyLoads: months.map((month, mIdx) => {
        const config = monthTeamConfig(team, month);
        return {
          month,
          existingCount: team.existingMonthlyLoads?.[month] ?? 0,
          assignedCount: newMonthLoads[tIdx][mIdx],
          minPatients: config.minPatients,
          maxPatients: config.maxPatients,
        };
      }),
      yearlyLoads: years.map((year, yIdx) => {
        const existing = team.existingYearlyLoads?.[year];
        return {
          year,
          existingCount: existing?.assignedCount ?? 0,
          assignedCount: newYearLoads[tIdx][yIdx],
          primiparousCount: (existing?.primiparousCount ?? 0) + newYearPrim[tIdx][yIdx],
          multiparousCount: (existing?.multiparousCount ?? 0) + newYearMulti[tIdx][yIdx],
          pec100Count: (existing?.pec100Count ?? 0) + newYearPec[tIdx][yIdx],
        };
      }),
    };
  });
  return { scores, teams: teamSummaries };
}

export function explainAssignments(
  request: CalculateRequest,
  assignment: number[],
  costs: number[][],
  candidates: CandidateTravelCost[],
  weights: Weights,
): AssignmentExplanation[] {
  const teamCount = request.teams.length;
  const newMonthLoads = new Map<string, number>();
  const yearPrim = new Map<string, number>();
  const yearKnown = new Map<string, number>();
  const yearTotalPrim = new Map<string, number>();
  const yearTotalKnown = new Map<string, number>();

  const years = new Set(request.patients.map((patient) => deliveryYear(patient.expectedDeliveryDate)));
  for (const year of years) {
    let totalPrim = 0;
    let totalKnown = 0;
    request.teams.forEach((team, tIdx) => {
      const existing = team.existingYearlyLoads?.[year];
      const prim = existing?.primiparousCount ?? 0;
      const known = prim + (existing?.multiparousCount ?? 0);
      yearPrim.set(`${tIdx}:${year}`, prim);
      yearKnown.set(`${tIdx}:${year}`, known);
      totalPrim += prim;
      totalKnown += known;
    });
    yearTotalPrim.set(year, totalPrim);
    yearTotalKnown.set(year, totalKnown);
  }

  assignment.forEach((teamIndex, patientIndex) => {
    const patient = request.patients[patientIndex];
    const monthKey = `${teamIndex}:${deliveryMonth(patient.expectedDeliveryDate)}`;
    newMonthLoads.set(monthKey, (newMonthLoads.get(monthKey) ?? 0) + 1);
    const year = deliveryYear(patient.expectedDeliveryDate);
    const yKey = `${teamIndex}:${year}`;
    if (patient.parity === "primiparous") {
      yearPrim.set(yKey, (yearPrim.get(yKey) ?? 0) + 1);
      yearTotalPrim.set(year, (yearTotalPrim.get(year) ?? 0) + 1);
    }
    yearKnown.set(yKey, (yearKnown.get(yKey) ?? 0) + 1);
    yearTotalKnown.set(year, (yearTotalKnown.get(year) ?? 0) + 1);
  });

  const costByPair = new Map<string, CandidateTravelCost>();
  for (const candidate of candidates) {
    costByPair.set(`${candidate.teamId}\u0000${candidate.patientId}`, candidate);
  }

  const result: AssignmentExplanation[] = [];
  assignment.forEach((teamIndex, patientIndex) => {
    const patient = request.patients[patientIndex];
    const month = deliveryMonth(patient.expectedDeliveryDate);
    const year = deliveryYear(patient.expectedDeliveryDate);
    const targetRatio = (yearTotalKnown.get(year) ?? 0) > 0
      ? (yearTotalPrim.get(year) ?? 0) / (yearTotalKnown.get(year) ?? 1)
      : 0;

    let nearestTravel = Infinity;
    for (let tIdx = 0; tIdx < teamCount; tIdx++) {
      const team = request.teams[tIdx];
      if (!monthTeamConfig(team, month).enabled) continue;
      if (patient.eligibleTeamIds?.length && !contains(patient.eligibleTeamIds, team.id)) continue;
      if (costs[tIdx][patientIndex] < nearestTravel) nearestTravel = costs[tIdx][patientIndex];
    }

    request.teams.forEach((team, candidateTeamIndex) => {
      const config = monthTeamConfig(team, month);
      if (!config.enabled) return;
      if (patient.eligibleTeamIds?.length && !contains(patient.eligibleTeamIds, team.id)) return;
      const candidate = costByPair.get(`${team.id}\u0000${patient.id}`);
      const memberSeconds = candidate?.memberSeconds ?? [];
      let closestMemberId = "";
      let closestMemberSeconds = 0;
      if (memberSeconds.length > 0) {
        let closest = memberSeconds[0];
        for (const member of memberSeconds.slice(1)) {
          if (member.seconds < closest.seconds) closest = member;
        }
        closestMemberId = closest.memberId;
        closestMemberSeconds = closest.seconds;
      }

      const existingMonth = team.existingMonthlyLoads?.[month] ?? 0;
      const finalLoad = existingMonth + (newMonthLoads.get(`${candidateTeamIndex}:${month}`) ?? 0) + Number(candidateTeamIndex !== teamIndex);
      let capacityScore = 100;
      if (config.maxPatients > config.minPatients) {
        const deviation = Math.abs(2 * finalLoad - config.minPatients - config.maxPatients) / (config.maxPatients - config.minPatients);
        capacityScore = Math.max(0, (1 - deviation) * 100);
      } else if (finalLoad > config.maxPatients) {
        capacityScore = 0;
      }

      const assignedTravel = costs[candidateTeamIndex][patientIndex];
      const geographyScore = assignedTravel > 0 ? Math.min(100, (nearestTravel / assignedTravel) * 100) : 100;

      let finalPrim = yearPrim.get(`${candidateTeamIndex}:${year}`) ?? 0;
      let finalKnown = yearKnown.get(`${candidateTeamIndex}:${year}`) ?? 0;
      if (candidateTeamIndex !== teamIndex) {
        if (patient.parity === "primiparous") finalPrim++;
        finalKnown++;
      }
      const parityScore = finalKnown > 0 ? (1 - Math.abs(finalPrim / finalKnown - targetRatio)) * 100 : 100;

      const criteriaScores = { capacity: capacityScore, geography: geographyScore, parity: parityScore };
      result.push({
        patientId: patient.id,
        teamId: team.id,
        meanTravelSeconds: assignedTravel,
        closestMemberId,
        closestMemberSeconds,
        matchScore: weights.capacity * capacityScore + weights.geography * geographyScore + weights.parity * parityScore,
        criteriaScores,
      });
    });
  });
  return result;
}

export function recalculateAfterMove(
  result: CalculateResponse,
  parities: Record<string, Parity> | undefined,
  assignments: CalculateResponse["assignments"],
  coordinatorEdited = false,
  patientMeta?: { dates?: Record<string, string>; pec100?: Record<string, boolean> },
): CalculateResponse {
  const teamIndex = new Map(result.teams.map((team, index) => [team.teamId, index]));
  const patientTeam = new Map(assignments.map((assignment) => [assignment.patientId, assignment.teamId]));
  const oldTeamByPatient = new Map(result.assignments.map((assignment) => [assignment.patientId, assignment.teamId]));
  const monthDelta = new Map<string, number>();
  const yearDelta = new Map<string, { assigned: number; prim: number; multi: number; pec: number }>();
  const addYearDelta = (teamId: string, year: string, sign: 1 | -1, parity: Parity | undefined, pec: boolean) => {
    const key = `${teamId}:${year}`;
    const entry = yearDelta.get(key) ?? { assigned: 0, prim: 0, multi: 0, pec: 0 };
    entry.assigned += sign;
    if (parity === "primiparous") entry.prim += sign;
    if (parity === "multiparous") entry.multi += sign;
    if (pec) entry.pec += sign;
    yearDelta.set(key, entry);
  };
  if (patientMeta?.dates) {
    for (const next of assignments) {
      const prevTeamId = oldTeamByPatient.get(next.patientId);
      if (!prevTeamId || prevTeamId === next.teamId) continue;
      const date = patientMeta.dates[next.patientId];
      if (!date || !isValidIsoDate(date)) continue;
      const month = deliveryMonth(date);
      const year = deliveryYear(date);
      const parity = parities?.[next.patientId];
      const pec = Boolean(patientMeta.pec100?.[next.patientId]);
      monthDelta.set(`${prevTeamId}:${month}`, (monthDelta.get(`${prevTeamId}:${month}`) ?? 0) - 1);
      monthDelta.set(`${next.teamId}:${month}`, (monthDelta.get(`${next.teamId}:${month}`) ?? 0) + 1);
      addYearDelta(prevTeamId, year, -1, parity, pec);
      addYearDelta(next.teamId, year, 1, parity, pec);
    }
  }
  const loads = result.teams.map(() => 0);
  const primiparous = result.teams.map(() => 0);
  const multiparous = result.teams.map(() => 0);
  let totalTravel = 0;
  const costs = new Map(result.candidateTravelCosts.map((cost) => [`${cost.patientId}:${cost.teamId}`, cost]));
  for (const assignment of assignments) {
    const index = teamIndex.get(assignment.teamId);
    if (index === undefined) continue;
    loads[index]++;
    if (parities?.[assignment.patientId] === "primiparous") primiparous[index]++;
    if (parities?.[assignment.patientId] === "multiparous") multiparous[index]++;
    totalTravel += costs.get(`${assignment.patientId}:${assignment.teamId}`)?.meanSeconds ?? 0;
  }

  const knownParity = primiparous.reduce((sum, count) => sum + count, 0) + multiparous.reduce((sum, count) => sum + count, 0);
  const batchPrimiparous = primiparous.reduce((sum, count) => sum + count, 0);
  const batchRatio = knownParity > 0 ? batchPrimiparous / knownParity : null;
  const capacityScore = result.teams.reduce((sum, team, index) => {
    const width = team.maxPatients - team.minPatients;
    return sum + (width > 0 ? Math.abs(2 * loads[index] - team.minPatients - team.maxPatients) / width : 0);
  }, 0) / Math.max(1, result.teams.length);
  const parityScore = knownParity > 0
    ? result.teams.reduce((sum, _team, index) => sum + Math.abs(knownParity * primiparous[index] - batchPrimiparous * (primiparous[index] + multiparous[index])), 0) / knownParity ** 2
    : null;
  const geographyScore = assignments.length > 0
    ? totalTravel / (assignments.length * result.settings.referenceTravelTimeMinutes * 60)
    : 0;
  const weights = result.settings.effectiveWeights;
  const totalScore = weights.capacity * capacityScore + weights.geography * geographyScore + weights.parity * (parityScore ?? 0);

  const updatedTeams = result.teams.map((team, index) => {
    const teamKnown = primiparous[index] + multiparous[index];
    return {
      ...team,
      assignedCount: loads[index],
      primiparousCount: primiparous[index],
      multiparousCount: multiparous[index],
      knownParityRatio: teamKnown > 0 ? primiparous[index] / teamKnown : null,
      batchTargetPrimiparousRatio: batchRatio,
      mixDeviation: teamKnown > 0 && batchRatio !== null ? Math.abs(primiparous[index] - batchRatio * teamKnown) : null,
      ...(team.monthlyLoads ? {
        monthlyLoads: team.monthlyLoads.map((entry) => ({
          ...entry,
          assignedCount: entry.assignedCount + (monthDelta.get(`${team.teamId}:${entry.month}`) ?? 0),
        })),
      } : {}),
      ...(team.yearlyLoads ? {
        yearlyLoads: team.yearlyLoads.map((entry) => {
          const delta = yearDelta.get(`${team.teamId}:${entry.year}`);
          if (!delta) return entry;
          return {
            ...entry,
            assignedCount: entry.assignedCount + delta.assigned,
            primiparousCount: entry.primiparousCount + delta.prim,
            multiparousCount: entry.multiparousCount + delta.multi,
            pec100Count: entry.pec100Count + delta.pec,
          };
        }),
      } : {}),
    };
  });

  return {
    ...result,
    ...(coordinatorEdited ? {
      resultStatus: "feasible" as const,
      solver: { ...result.solver, status: "coordinator_adjusted", objective: totalScore, bestBound: undefined, relativeGap: undefined },
    } : {}),
    assignments,
    scores: {
      capacity: capacityScore,
      geography: geographyScore,
      parity: parityScore,
      total: totalScore,
    },
    teams: updatedTeams,
    assignmentExplanations: updatedTeams.flatMap((team) => assignments.flatMap((assignment) => {
      const cost = costs.get(`${assignment.patientId}:${team.teamId}`);
      if (!cost) return [];
      const currentTeamId = patientTeam.get(assignment.patientId);
      const currentIndex = currentTeamId === undefined ? undefined : teamIndex.get(currentTeamId);
      const targetIndex = teamIndex.get(team.teamId);
      if (targetIndex === undefined) return [];
      const date = patientMeta?.dates?.[assignment.patientId];
      const monthEntry = date && isValidIsoDate(date)
        ? team.monthlyLoads?.find((entry) => entry.month === deliveryMonth(date))
        : undefined;
      const minCap = monthEntry ? monthEntry.minPatients : team.minPatients;
      const maxCap = monthEntry ? monthEntry.maxPatients : team.maxPatients;
      const baseLoad = monthEntry ? monthEntry.existingCount + monthEntry.assignedCount : loads[targetIndex];
      const finalLoad = baseLoad + Number(currentIndex !== targetIndex);
      const width = maxCap - minCap;
      const capacityFit = width > 0
        ? Math.max(0, 1 - Math.abs(2 * finalLoad - minCap - maxCap) / width) * 100
        : finalLoad > maxCap ? 0 : 100;
      let targetPrim = primiparous[targetIndex];
      let targetMulti = multiparous[targetIndex];
      if (currentIndex !== targetIndex) {
        const parity = parities?.[assignment.patientId];
        if (parity === "primiparous") targetPrim++;
        if (parity === "multiparous") targetMulti++;
      }
      const teamKnown = targetPrim + targetMulti;
      const parityFit = teamKnown > 0 && batchRatio !== null ? (1 - Math.abs(targetPrim / teamKnown - batchRatio)) * 100 : 100;
      const nearest = Math.min(...updatedTeams.map((candidateTeam) => costs.get(`${assignment.patientId}:${candidateTeam.teamId}`)?.meanSeconds ?? Infinity));
      const geographyFit = cost.meanSeconds > 0 ? Math.min(100, nearest / cost.meanSeconds * 100) : 100;
      const criteriaScores = { capacity: capacityFit, geography: geographyFit, parity: parityFit };
      const closestMember = cost.memberSeconds.reduce<(typeof cost.memberSeconds)[number] | null>((best, member) => !best || member.seconds < best.seconds ? member : best, null);
      return [{
        patientId: assignment.patientId,
        teamId: team.teamId,
        meanTravelSeconds: cost.meanSeconds,
        closestMemberId: closestMember?.memberId ?? "",
        closestMemberSeconds: closestMember?.seconds ?? 0,
        matchScore: weights.capacity * capacityFit + weights.geography * geographyFit + weights.parity * parityFit,
        criteriaScores,
      }];
    })),
  };
}
