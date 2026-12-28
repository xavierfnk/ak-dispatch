import type { CalculateResponse } from "../response";
import type { CalculateRequest } from "../types";
import { DispatchValidationError, ProviderError } from "./errors.ts";
import { googleRoutesProvider } from "./googleRoutes.ts";
import { optimize } from "./optimizer.ts";
import {
  deliveryMonth,
  explainAssignments,
  isValidIsoDate,
  monthTeamConfig,
  parityTotals,
  summarize,
} from "./scoring.ts";
import type { Location, RouteMatrix, RouteProvider, Weights } from "./types";
import { finite } from "./utils.ts";

const maxPatients = 40;
const maxTeams = 20;
const maxMembers = 250;
const maxCapacity = 1_000_000;
const maxRouteElements = 625;
const fixedWeights: Weights = { capacity: 0.8, geography: 0.15, parity: 0.05 };
const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;
const yearPattern = /^\d{4}$/;

const errorMessages: Record<string, string> = {
  missing_api_key: "Ajoutez votre clé Google Maps dans Configuration avant de calculer les trajets.",
  invalid_request: "Vérifiez les informations saisies avant de relancer le calcul.",
  provider_quota_exceeded: "Le quota de l’API Google Routes est atteint. Réessayez plus tard.",
  provider_unavailable: "Google Routes est momentanément indisponible. Réessayez.",
  provider_rejected: "Google Routes a refusé la requête. Vérifiez la clé API et les lieux saisis.",
  provider_invalid_response: "Google Routes a renvoyé une réponse inattendue. Réessayez.",
  calculation_failed: "Le calcul n’a pas abouti. Réessayez.",
};

export function calculationErrorMessage(code: string): string {
  return errorMessages[code] ?? errorMessages.calculation_failed;
}

export async function calculatePlan(request: CalculateRequest, apiKey: string): Promise<CalculateResponse> {
  const key = apiKey.trim();
  if (!key) throw new Error(calculationErrorMessage("missing_api_key"));

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);
  try {
    return await calculateWithProvider(request, googleRoutesProvider(key), maxRouteElements, controller.signal);
  } catch (error) {
    if (error instanceof ProviderError) throw new Error(calculationErrorMessage(error.code));
    if (error instanceof DispatchValidationError) throw new Error(calculationErrorMessage("invalid_request"));
    console.error(error);
    throw new Error(calculationErrorMessage("calculation_failed"));
  } finally {
    clearTimeout(timeout);
  }
}

export async function calculateWithProvider(
  request: CalculateRequest,
  provider: RouteProvider,
  routeLimit: number,
  signal?: AbortSignal,
): Promise<CalculateResponse> {
  const effectiveRequest: CalculateRequest = {
    ...request,
    settings: { ...request.settings, weights: { ...fixedWeights } },
  };
  const issues = validate(effectiveRequest);
  if (issues.length > 0) throw new DispatchValidationError(issues);

  let effectiveWeights = { ...fixedWeights };
  const { known } = parityTotals(effectiveRequest.patients, effectiveRequest.teams);
  if (known === 0) {
    const total = effectiveWeights.capacity + effectiveWeights.geography;
    effectiveWeights = {
      capacity: effectiveWeights.capacity / total,
      geography: effectiveWeights.geography / total,
      parity: 0,
    };
  }

  const response: CalculateResponse = {
    requestId: effectiveRequest.requestId,
    resultStatus: "infeasible",
    solver: { name: "exact local branch-and-bound", status: "infeasible", runtimeMs: 0 },
    routeLookup: {
      provider: provider.name,
      routingPreference: provider.routingPreference,
      lookedUpAt: "",
      elementCount: 0,
    },
    settings: {
      configuredWeights: { ...effectiveRequest.settings.weights },
      effectiveWeights: { ...effectiveWeights },
      referenceTravelTimeMinutes: effectiveRequest.settings.referenceTravelTimeMinutes,
    },
    scores: null,
    assignments: [],
    teams: [],
    candidateTravelCosts: [],
    assignmentExplanations: [],
    unresolvedRoutes: [],
    issues: [],
  };

  const patientsByMonth = new Map<string, number>();
  for (const patient of effectiveRequest.patients) {
    const month = deliveryMonth(patient.expectedDeliveryDate);
    patientsByMonth.set(month, (patientsByMonth.get(month) ?? 0) + 1);
  }
  for (const [month, count] of patientsByMonth.entries()) {
    let available = 0;
    for (const team of effectiveRequest.teams) {
      const config = monthTeamConfig(team, month);
      if (!config.enabled) continue;
      const existing = team.existingMonthlyLoads?.[month] ?? 0;
      available += Math.max(0, config.maxPatients - existing);
    }
    if (count > available) {
      response.issues.push(`Aggregate team capacity cannot fit ${month}.`);
      return response;
    }
  }

  const requiredRouteElements = provider.estimateElements
    ? provider.estimateElements(effectiveRequest)
    : routeElementCount(effectiveRequest) * provider.routeModesPerPair;
  if (routeLimit > 0 && requiredRouteElements > routeLimit) {
    throw new DispatchValidationError([
      `This calculation requires ${requiredRouteElements} route elements; the configured per-calculation limit is ${routeLimit}.`,
    ]);
  }

  response.routeLookup.lookedUpAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const rawMatrix = await provider.compute(effectiveRequest, signal);
  validateMatrix(rawMatrix, effectiveRequest.teams.length, effectiveRequest.patients.length);
  const matrix = applyMonthOverrides(effectiveRequest, rawMatrix);
  response.routeLookup.elementCount = matrix.elementCount;
  response.candidateTravelCosts = matrix.candidateCosts;
  response.birthCentreTravelTimes = matrix.birthCentreTravelTimes;
  response.unresolvedRoutes = matrix.unresolvedRoutes;
  if (matrix.unresolvedRoutes.length > 0) {
    response.resultStatus = "needs_review";
    response.solver.status = "not_run";
    response.issues.push("One or more required member routes are unresolved. Correct the locations before calculating assignments.");
    return response;
  }

  const started = performance.now();
  const search = optimize(effectiveRequest, matrix.costs, effectiveWeights);
  response.solver.runtimeMs = Math.floor(performance.now() - started);
  response.solver.status = search.status;
  if (search.status === "infeasible") {
    response.issues.push("No complete assignment satisfies team capacities, eligibility restrictions, and PEC 100% balance.");
    return response;
  }
  if (search.status === "time_limit") {
    response.resultStatus = "needs_review";
    response.issues.push("The local search reached its time limit before finding a complete assignment.");
    return response;
  }

  if (search.status === "optimal") {
    response.resultStatus = "optimal";
  } else {
    response.resultStatus = "feasible";
    response.solver.bestBound = 0;
    if (search.objective > 0) response.solver.relativeGap = search.objective / Math.abs(search.objective);
  }
  response.solver.objective = search.objective;

  const teamForPatient = new Array<number>(effectiveRequest.patients.length);
  search.assignment.forEach((teamIndex, patientIndex) => {
    teamForPatient[patientIndex] = teamIndex;
    response.assignments.push({
      patientId: effectiveRequest.patients[patientIndex].id,
      teamId: effectiveRequest.teams[teamIndex].id,
    });
  });
  const summary = summarize(effectiveRequest, teamForPatient, matrix.costs, effectiveWeights);
  response.scores = summary.scores;
  response.teams = summary.teams;
  response.assignmentExplanations = explainAssignments(effectiveRequest, search.assignment, matrix.costs, matrix.candidateCosts, effectiveWeights);
  return response;
}

function applyMonthOverrides(request: CalculateRequest, matrix: RouteMatrix): RouteMatrix {
  const hasOverrides = request.teams.some((team) => team.monthOverrides && Object.keys(team.monthOverrides).length > 0);
  if (!hasOverrides) return matrix;

  const teamIndexById = new Map(request.teams.map((team, index) => [team.id, index]));
  const patientIndexById = new Map(request.patients.map((patient, index) => [patient.id, index]));
  const costs = matrix.costs.map((row) => [...row]);

  const isDisabled = (teamId: string, patientId: string, memberId?: string): boolean => {
    const tIdx = teamIndexById.get(teamId);
    const pIdx = patientIndexById.get(patientId);
    if (tIdx === undefined || pIdx === undefined) return false;
    const month = deliveryMonth(request.patients[pIdx].expectedDeliveryDate);
    const config = monthTeamConfig(request.teams[tIdx], month);
    if (!config.enabled) return true;
    return Boolean(memberId && config.disabledMemberIds.includes(memberId));
  };

  const unresolvedRoutes = matrix.unresolvedRoutes.filter(
    (route) => !isDisabled(route.teamId, route.patientId, route.memberId),
  );

  const candidateCosts = matrix.candidateCosts.flatMap((candidate) => {
    const tIdx = teamIndexById.get(candidate.teamId);
    const pIdx = patientIndexById.get(candidate.patientId);
    if (tIdx === undefined || pIdx === undefined) return [candidate];
    const month = deliveryMonth(request.patients[pIdx].expectedDeliveryDate);
    const config = monthTeamConfig(request.teams[tIdx], month);
    if (!config.enabled) return [];
    if (config.disabledMemberIds.length === 0) return [candidate];
    const disabled = new Set(config.disabledMemberIds);
    const activeMembers = candidate.memberSeconds.filter((member) => !disabled.has(member.memberId));
    if (activeMembers.length === 0) return [];
    const meanSeconds = activeMembers.reduce((sum, member) => sum + member.seconds, 0) / activeMembers.length;
    costs[tIdx][pIdx] = meanSeconds;
    return [{ ...candidate, meanSeconds, memberSeconds: activeMembers }];
  });

  return { ...matrix, costs, candidateCosts, unresolvedRoutes };
}

function validate(request: CalculateRequest): string[] {
  const issues: string[] = [];
  if (!request.requestId.trim()) issues.push("A request token is required.");
  if (request.patients.length > maxPatients) {
    issues.push(`The local optimizer supports at most ${maxPatients} patients per calculation.`);
  }
  if (request.teams.length > maxTeams) {
    issues.push(`The local optimizer supports at most ${maxTeams} teams per calculation.`);
  }

  const ids = new Set<string>();
  const addId = (id: string) => {
    if (!id.trim() || ids.has(id)) {
      issues.push("Patient, team, and member request tokens must be non-empty and unique.");
      return;
    }
    ids.add(id);
  };
  const teamIds = new Set(request.teams.map((team) => team.id));
  for (const team of request.teams) addId(team.id);
  for (const patient of request.patients) {
    addId(patient.id);
    if (!isValidIsoDate(patient.expectedDeliveryDate)) {
      issues.push("Each patient must have a valid expected delivery date (YYYY-MM-DD).");
    }
    const parity: string = patient.parity;
    if (parity !== "primiparous" && parity !== "multiparous") {
      issues.push("Patient parity must be primiparous or multiparous.");
    }
    const locationIssue = validateLocation(patient.location);
    if (locationIssue) issues.push(locationIssue);
    const seenEligible = new Set<string>();
    for (const teamId of patient.eligibleTeamIds ?? []) {
      if (!teamIds.has(teamId) || seenEligible.has(teamId)) {
        issues.push("Eligibility restrictions must reference unique teams in this request.");
        break;
      }
      seenEligible.add(teamId);
    }
  }

  let totalMembers = 0;
  for (const team of request.teams) {
    if (!Number.isInteger(team.minPatients) || !Number.isInteger(team.maxPatients) || team.minPatients < 0 || team.maxPatients < team.minPatients || team.maxPatients > maxCapacity) {
      issues.push(`Team capacities must be ordered non-negative integers no greater than ${maxCapacity}.`);
    }
    if (team.members.length === 0) issues.push("Every team must have at least one member.");
    totalMembers += team.members.length;
    const memberIds = new Set<string>();
    for (const member of team.members) {
      addId(member.id);
      memberIds.add(member.id);
      const locationIssue = validateLocation(member.location);
      if (locationIssue) issues.push(locationIssue);
      if (member.travelMode !== undefined && member.travelMode !== "BICYCLE" && member.travelMode !== "TRANSIT" && member.travelMode !== "DRIVE") {
        issues.push("Member travel mode must be BICYCLE, TRANSIT, or DRIVE.");
      }
    }
    for (const [month, count] of Object.entries(team.existingMonthlyLoads ?? {})) {
      if (!monthPattern.test(month) || !Number.isInteger(count) || count < 0) {
        issues.push("Existing monthly loads must use YYYY-MM keys and non-negative integer counts.");
        break;
      }
    }
    for (const [year, load] of Object.entries(team.existingYearlyLoads ?? {})) {
      const counts = [load.assignedCount, load.primiparousCount ?? 0, load.multiparousCount ?? 0, load.pec100Count ?? 0];
      if (!yearPattern.test(year) || counts.some((count) => !Number.isInteger(count) || count < 0)) {
        issues.push("Existing yearly loads must use YYYY keys and non-negative integer counts.");
        break;
      }
    }
    for (const [month, override] of Object.entries(team.monthOverrides ?? {})) {
      if (!monthPattern.test(month)) {
        issues.push("Month overrides must use YYYY-MM keys.");
        break;
      }
      const min = override.minPatients ?? team.minPatients;
      const max = override.maxPatients ?? team.maxPatients;
      if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < min || max > maxCapacity) {
        issues.push(`Team capacities must be ordered non-negative integers no greater than ${maxCapacity}.`);
        break;
      }
      const disabled = new Set(override.disabledMemberIds ?? []);
      if ([...disabled].some((id) => !memberIds.has(id))) {
        issues.push("Disabled member overrides must reference members of the same team.");
        break;
      }
      if (override.enabled !== false && disabled.size >= team.members.length) {
        issues.push("Every active team must have at least one active member.");
        break;
      }
    }
  }
  if (totalMembers > maxMembers) {
    issues.push(`The local optimizer supports at most ${maxMembers} team members per calculation.`);
  }

  if (request.settings.birthCentre) {
    const locationIssue = validateLocation(request.settings.birthCentre);
    if (locationIssue) issues.push(locationIssue);
  }
  const weights = request.settings.weights;
  const weightSum = weights.capacity + weights.geography + weights.parity;
  if (!finite(weights.capacity) || !finite(weights.geography) || !finite(weights.parity) || weights.capacity < 0 || weights.geography < 0 || weights.parity < 0 || Math.abs(weightSum - 1) > 1e-6) {
    issues.push("Objective weights must be non-negative and sum to 1.");
  }
  if (!finite(request.settings.referenceTravelTimeMinutes) || request.settings.referenceTravelTimeMinutes <= 0) {
    issues.push("Reference travel time must be positive.");
  }
  const { known } = parityTotals(request.patients, request.teams);
  if (known === 0 && weights.capacity + weights.geography <= 0) {
    issues.push("Capacity or geography must have a positive weight when parity is unavailable.");
  }
  return issues;
}

function validateLocation(location: Location): string {
  const address = (location as { address?: string }).address?.trim() ?? "";
  const placeId = (location as { placeId?: string }).placeId?.trim() ?? "";
  const representations = Number(address !== "") + Number(placeId !== "");
  if (representations !== 1) return "Each location must contain exactly one address or place ID.";
  if (address.length > 500) return "Location address is too long.";
  if (placeId.length > 512) return "Location place ID is too long.";
  return "";
}

function validateMatrix(matrix: RouteMatrix, teamCount: number, patientCount: number) {
  if (matrix.costs.length !== teamCount) throw new ProviderError("provider_invalid_response");
  for (const row of matrix.costs) {
    if (row.length !== patientCount) throw new ProviderError("provider_invalid_response");
    for (const seconds of row) {
      if (!finite(seconds) || seconds < 0) throw new ProviderError("provider_invalid_response");
    }
  }
}

function routeElementCount(request: CalculateRequest): number {
  let elements = request.settings.birthCentre ? request.patients.length : 0;
  for (const team of request.teams) elements += team.members.length * request.patients.length;
  return elements;
}
