import { pecBoundsForYear } from "./dispatch/scoring.ts";
import type { CalculateResponse } from "./response.ts";

export interface PecMoveRun {
  patientPEC100?: Record<string, boolean>;
  result: {
    teams: Array<Pick<CalculateResponse["teams"][number], "teamId">>;
    assignments: Array<Pick<CalculateResponse["assignments"][number], "patientId" | "teamId">>;
  };
}

export function movePreservesPEC(
  run: PecMoveRun,
  patientId: string,
  targetTeamId: string,
  existingPecByTeam?: Record<string, number>,
): boolean {
  if (!run.patientPEC100?.[patientId]) return true;
  const teamIds = run.result.teams.map((team) => team.teamId);
  if (teamIds.length === 0) return true;
  const existingCounts = teamIds.map((id) => existingPecByTeam?.[id] ?? 0);
  const batchCounts = new Map(teamIds.map((id) => [id, 0]));
  let batchPecTotal = 0;
  for (const assignment of run.result.assignments) {
    if (!run.patientPEC100?.[assignment.patientId]) continue;
    batchPecTotal++;
    const teamId = assignment.patientId === patientId ? targetTeamId : assignment.teamId;
    batchCounts.set(teamId, (batchCounts.get(teamId) ?? 0) + 1);
  }
  const bounds = pecBoundsForYear(existingCounts, batchPecTotal);
  return teamIds.every((id, index) => {
    const finalCount = existingCounts[index] + (batchCounts.get(id) ?? 0);
    return finalCount >= bounds[index].min && finalCount <= bounds[index].max;
  });
}
