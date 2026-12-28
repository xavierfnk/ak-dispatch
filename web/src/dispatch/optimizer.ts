import type { CalculateRequest } from "../types";
import type { Weights } from "./types";
import {
  annualTargetShares,
  deliveryMonth,
  deliveryYear,
  monthTeamConfig,
  monthlyTeamCapacityCost,
  pecBoundsForYear,
  summarize,
} from "./scoring.ts";
import { contains } from "./utils.ts";

const searchLimitMs = 2000;

export interface SearchResult {
  assignment: number[];
  objective: number;
  capacityObjective: number;
  secondaryObjective: number;
  status: "optimal" | "feasible" | "infeasible" | "time_limit";
}

interface ObjectiveBound {
  capacity: number;
  secondary: number;
}

export function optimize(request: CalculateRequest, costs: number[][], weights: Weights): SearchResult {
  const started = performance.now();
  const patients = request.patients;
  const teams = request.teams;
  const n = patients.length;
  const teamCount = teams.length;

  if (n === 0) {
    return { assignment: [], objective: 0, capacityObjective: 0, secondaryObjective: 0, status: "optimal" };
  }

  const months = [...new Set(patients.map((patient) => deliveryMonth(patient.expectedDeliveryDate)))].sort();
  const years = [...new Set(patients.map((patient) => deliveryYear(patient.expectedDeliveryDate)))].sort();
  const monthCount = months.length;
  const yearCount = years.length;
  const monthIndexByKey = new Map(months.map((month, index) => [month, index]));
  const yearIndexByKey = new Map(years.map((year, index) => [year, index]));
  const patientMonth = patients.map((patient) => monthIndexByKey.get(deliveryMonth(patient.expectedDeliveryDate))!);
  const patientYear = patients.map((patient) => yearIndexByKey.get(deliveryYear(patient.expectedDeliveryDate))!);

  const enabledM = Array.from({ length: teamCount }, () => new Array<boolean>(monthCount).fill(true));
  const minM = Array.from({ length: teamCount }, () => new Array<number>(monthCount).fill(0));
  const maxM = Array.from({ length: teamCount }, () => new Array<number>(monthCount).fill(0));
  const existingM = Array.from({ length: teamCount }, () => new Array<number>(monthCount).fill(0));
  const remainingCapM = Array.from({ length: teamCount }, () => new Array<number>(monthCount).fill(0));
  let activeMonthCells = 0;

  for (let t = 0; t < teamCount; t++) {
    for (let m = 0; m < monthCount; m++) {
      const month = months[m];
      const config = monthTeamConfig(teams[t], month);
      enabledM[t][m] = config.enabled;
      minM[t][m] = config.minPatients;
      maxM[t][m] = config.maxPatients;
      existingM[t][m] = teams[t].existingMonthlyLoads?.[month] ?? 0;
      remainingCapM[t][m] = config.enabled ? Math.max(0, config.maxPatients - existingM[t][m]) : 0;
      if (config.enabled) activeMonthCells++;
    }
  }

  const existingY = Array.from({ length: teamCount }, (_, t) =>
    years.map((year) => teams[t].existingYearlyLoads?.[year]?.assignedCount ?? 0),
  );
  const existingPecY = Array.from({ length: teamCount }, (_, t) =>
    years.map((year) => teams[t].existingYearlyLoads?.[year]?.pec100Count ?? 0),
  );
  const batchCountY = new Array<number>(yearCount).fill(0);
  const batchPecY = new Array<number>(yearCount).fill(0);
  for (let p = 0; p < n; p++) {
    batchCountY[patientYear[p]]++;
    if (patients[p].eligiblePec100) batchPecY[patientYear[p]]++;
  }
  const totalYearLoad = years.map((_, y) =>
    batchCountY[y] + existingY.reduce((sum, teamCounts) => sum + teamCounts[y], 0),
  );
  const shares = annualTargetShares(teams);
  const pecBounds = years.map((_, y) =>
    pecBoundsForYear(existingPecY.map((teamCounts) => teamCounts[y]), batchPecY[y]),
  );

  const options: number[][] = patients.map((patient, patientIndex) => {
    const m = patientMonth[patientIndex];
    const eligible: number[] = [];
    teams.forEach((team, teamIndex) => {
      if (!enabledM[teamIndex][m] || remainingCapM[teamIndex][m] <= 0) return;
      if (!patient.eligibleTeamIds?.length || contains(patient.eligibleTeamIds, team.id)) eligible.push(teamIndex);
    });
    eligible.sort((a, b) => {
      if (costs[a][patientIndex] === costs[b][patientIndex]) return teams[a].id < teams[b].id ? -1 : teams[a].id > teams[b].id ? 1 : 0;
      return costs[a][patientIndex] - costs[b][patientIndex];
    });
    return eligible;
  });
  if (options.some((list) => list.length === 0)) return emptyResult("infeasible");

  const order = Array.from({ length: n }, (_, index) => index).sort((a, b) => {
    if (options[a].length !== options[b].length) return options[a].length - options[b].length;
    return patients[a].id < patients[b].id ? -1 : patients[a].id > patients[b].id ? 1 : 0;
  });

  const remainingInMonth = Array.from({ length: n + 1 }, () => new Array<number>(monthCount).fill(0));
  const remainingEligibleM = Array.from({ length: n + 1 }, () =>
    Array.from({ length: teamCount }, () => new Array<number>(monthCount).fill(0)),
  );
  const remainingEligibleY = Array.from({ length: n + 1 }, () =>
    Array.from({ length: teamCount }, () => new Array<number>(yearCount).fill(0)),
  );
  const remainingPecY = Array.from({ length: n + 1 }, () =>
    Array.from({ length: teamCount }, () => new Array<number>(yearCount).fill(0)),
  );

  for (let depth = n - 1; depth >= 0; depth--) {
    remainingInMonth[depth] = [...remainingInMonth[depth + 1]];
    for (let t = 0; t < teamCount; t++) {
      remainingEligibleM[depth][t] = [...remainingEligibleM[depth + 1][t]];
      remainingEligibleY[depth][t] = [...remainingEligibleY[depth + 1][t]];
      remainingPecY[depth][t] = [...remainingPecY[depth + 1][t]];
    }
    const p = order[depth];
    const m = patientMonth[p];
    const y = patientYear[p];
    remainingInMonth[depth][m]++;
    const isPec = Boolean(patients[p].eligiblePec100);
    for (const t of options[p]) {
      remainingEligibleM[depth][t][m]++;
      remainingEligibleY[depth][t][y]++;
      if (isPec) remainingPecY[depth][t][y]++;
    }
  }

  const newMonthLoads = Array.from({ length: teamCount }, () => new Array<number>(monthCount).fill(0));
  const newYearLoads = Array.from({ length: teamCount }, () => new Array<number>(yearCount).fill(0));
  const pecLoads = existingPecY.map((row) => [...row]);
  const assignment = new Array<number>(n).fill(0);

  let best: SearchResult = {
    assignment: [],
    objective: Infinity,
    capacityObjective: Infinity,
    secondaryObjective: Infinity,
    status: "optimal",
  };
  let found = false;
  let timedOut = false;
  const deadline = started + searchLimitMs;

  const canStillFit = (depth: number): boolean => {
    for (let m = 0; m < monthCount; m++) {
      let freeSlots = 0;
      for (let t = 0; t < teamCount; t++) {
        freeSlots += remainingCapM[t][m] - newMonthLoads[t][m];
      }
      if (freeSlots < remainingInMonth[depth][m]) return false;
    }
    for (let y = 0; y < yearCount; y++) {
      for (let t = 0; t < teamCount; t++) {
        const bound = pecBounds[y][t];
        if (pecLoads[t][y] > bound.max || pecLoads[t][y] + remainingPecY[depth][t][y] < bound.min) return false;
      }
    }
    return true;
  };

  const lowerBound = (depth: number, geographySeconds: number): ObjectiveBound => {
    let geoLb = geographySeconds;
    for (let i = depth; i < n; i++) {
      const p = order[i];
      const m = patientMonth[p];
      let minCost = Infinity;
      for (const t of options[p]) {
        if (newMonthLoads[t][m] < remainingCapM[t][m] && costs[t][p] < minCost) {
          minCost = costs[t][p];
        }
      }
      if (minCost === Infinity) return { capacity: Infinity, secondary: Infinity };
      geoLb += minCost;
    }

    let monthlySum = 0;
    for (let m = 0; m < monthCount; m++) {
      for (let t = 0; t < teamCount; t++) {
        if (!enabledM[t][m]) continue;
        const low = existingM[t][m] + newMonthLoads[t][m];
        const high = Math.max(low, Math.min(maxM[t][m], low + remainingEligibleM[depth][t][m]));
        const mid = (minM[t][m] + maxM[t][m]) / 2;
        const loC = Math.max(low, Math.min(high, Math.floor(mid)));
        const hiC = Math.max(low, Math.min(high, Math.ceil(mid)));
        monthlySum += Math.min(
          monthlyTeamCapacityCost(loC, minM[t][m], maxM[t][m]),
          monthlyTeamCapacityCost(hiC, minM[t][m], maxM[t][m]),
        );
      }
    }
    const monthlyLb = activeMonthCells > 0 ? monthlySum / activeMonthCells : 0;

    let yearlySum = 0;
    for (let y = 0; y < yearCount; y++) {
      const totalY = totalYearLoad[y];
      if (totalY <= 0) continue;
      let dev = 0;
      for (let t = 0; t < teamCount; t++) {
        const low = existingY[t][y] + newYearLoads[t][y];
        const high = low + remainingEligibleY[depth][t][y];
        const target = totalY * shares[t];
        const loC = Math.max(low, Math.min(high, Math.floor(target)));
        const hiC = Math.max(low, Math.min(high, Math.ceil(target)));
        dev += Math.min(Math.abs(loC - target), Math.abs(hiC - target));
      }
      yearlySum += dev / totalY;
    }
    const yearlyLb = yearCount > 0 ? yearlySum / yearCount : 0;
    const capacityLb = monthlyLb + 0.5 * yearlyLb;

    const geoScoreLb = geoLb / (n * request.settings.referenceTravelTimeMinutes * 60);
    return { capacity: capacityLb, secondary: weights.geography * geoScoreLb };
  };

  const visit = (depth: number, geographySeconds: number) => {
    if (timedOut) return;
    if (performance.now() > deadline) {
      timedOut = true;
      return;
    }
    if (!canStillFit(depth)) return;
    if (found && cannotBeat(lowerBound(depth, geographySeconds), best)) return;
    if (depth === n) {
      const { scores } = summarize(request, assignment, costs, weights);
      let secondary = weights.geography * scores.geography;
      if (scores.parity !== null) secondary += weights.parity * scores.parity;
      if (
        !found
        || scores.capacity < best.capacityObjective - 1e-12
        || (Math.abs(scores.capacity - best.capacityObjective) <= 1e-12 && secondary < best.secondaryObjective - 1e-12)
      ) {
        best = {
          assignment: [...assignment],
          objective: scores.total,
          capacityObjective: scores.capacity,
          secondaryObjective: secondary,
          status: "optimal",
        };
        found = true;
      }
      return;
    }

    const p = order[depth];
    const m = patientMonth[p];
    const y = patientYear[p];
    const isPec = Boolean(patients[p].eligiblePec100);
    for (const t of options[p]) {
      if (newMonthLoads[t][m] >= remainingCapM[t][m]) continue;
      newMonthLoads[t][m]++;
      newYearLoads[t][y]++;
      if (isPec) pecLoads[t][y]++;
      assignment[p] = t;
      visit(depth + 1, geographySeconds + costs[t][p]);
      newMonthLoads[t][m]--;
      newYearLoads[t][y]--;
      if (isPec) pecLoads[t][y]--;
      if (timedOut) return;
    }
  };

  visit(0, 0);
  if (timedOut) {
    if (found) {
      best.status = "feasible";
      return best;
    }
    return emptyResult("time_limit");
  }
  if (!found) return emptyResult("infeasible");
  return best;
}

function emptyResult(status: "infeasible" | "time_limit"): SearchResult {
  return { assignment: [], objective: 0, capacityObjective: 0, secondaryObjective: 0, status };
}

function cannotBeat(bound: ObjectiveBound, best: SearchResult): boolean {
  const tolerance = 1e-12;
  if (bound.capacity > best.capacityObjective + tolerance) return true;
  return Math.abs(bound.capacity - best.capacityObjective) <= tolerance && bound.secondary >= best.secondaryObjective - tolerance;
}
