# Refactor: Patient-First Dispatch Flow

Status: Complete

## Goal

Invert the primary user journey from a cohort-splitting calendar to a direct **"Dispatch new patients"** flow:

- Coordinators enter new (unassigned) patients with a planned delivery date (`YYYY-MM-DD`), set individually or grouped.
- The app calculates travel times via Google Routes and proposes team assignments based on each team's **existing monthly load** (around the delivery month) and **target-year cumulative load**.
- Validated assignments are persisted locally as each team's existing load; Google route durations remain in-memory only.
- The calendar becomes a secondary view showing dispatched patients by month, where coordinators can also manually add, assign, or reassign patients.

## Locked Domain Decisions

1. **Monthly capacities (`Team.minPatients`, `Team.maxPatients`)**:
   - Expressed per calendar month (`YYYY-MM`), unchanged on `Team`.
   - `existingMonthLoad + newMonthLoad <= maxPatients` is a **hard cap**.
   - `minPatients` is a **soft priority**: teams below `minPatients` in that month are loaded first, so partial batches into an under-loaded month remain feasible.
2. **Target-year base (`YYYY`)**:
   - Annual load balance, parity ratio, and PEC 100% balance use the **patient's delivery year** (`existingYear + newBatch`).
   - If manual calendar assignments already created a PEC 100% spread `> 1`, the optimizer assigns new PEC 100% patients to the least-loaded teams instead of becoming permanently infeasible.
3. **Existing load management**:
   - Lives in the secondary **Calendrier** view, where coordinators inspect monthly/yearly team loads and can manually assign/edit/remove patients.
4. **Per-period overrides**:
   - Keep lightweight per-month overrides inside a dispatch session (team enabled/disabled, active midwives, custom monthly `minPatients`/`maxPatients`).

## Architectural Boundaries to Preserve

- Keep patient/member names and stable IDs in the frontend; send only request-scoped tokens and locations to Google Routes.
- Send only **new** patients being dispatched (never existing assigned patients) to Google Routes.
- Keep Google route results in app memory only; persist only validated `assignedTeamId` and patient metadata in IndexedDB / JSON backups.
- Keep `task check` (`npm test` + `npm run build`) green at the end of every slice.

---

## Slices

### [x] Slice 1 — Load & Optimizer Engine
- **Scope**:
  - Evolve `CalculateRequest` / `CalculateResponse` (`web/src/types.ts`, `web/src/response.ts`) to carry per-patient `expectedDeliveryDate`, existing monthly & target-year team loads, and optional per-month overrides.
  - Update `web/src/dispatch/calculate.ts`, `scoring.ts`, `optimizer.ts`, and `web/src/pec.ts` for:
    - Hard monthly `maxPatients` cap + soft monthly `minPatients` priority.
    - Cumulative target-year load, parity, and PEC 100% balance.
    - Per-month midwife exclusions when computing team mean travel time (keeping `googleRoutes.ts` minimal).
  - Unify manual-move recalculation in `scoring.ts` (remove duplicate `recalculateAfterMove` from `App.tsx`).
- **Verification**:
  - Unit tests in `web/tests/dispatch.test.ts` and `web/tests/pec.test.ts` covering multi-month batches, cross-year batches, existing-load priority, manual PEC imbalance recovery, and 20–40 patient performance within the 2s limit.
  - `task check` passes.

### [x] Slice 2 — Patient-Centric Storage, Migration & Backup v2
- **Scope**:
  - Add `expectedDeliveryDate` and `assignedTeamId: string | null` to `Patient` (`web/src/types.ts`).
  - Add Dexie v2 `patients` table (`web/src/db.ts`) + safe startup migration flattening v1 `cohorts` into `patients` (deriving default dates from cohort periods).
  - Update `web/src/backup.ts` to `schemaVersion: 2` with v1 import conversion.
  - Update `web/src/sample.ts` to seed realistic existing yearly load plus unassigned draft patients.
- **Verification**:
  - Updated `web/tests/backup.test.ts` covering v2 round-trip and v1-to-v2 import migration.
  - `task check` passes.

### [x] Slice 3 — New Primary Flow: "Répartir"
- **Scope**:
  - Invert default landing view in `web/src/App.tsx` (+ `web/src/styles.css`) to **Répartir** (unassigned patient queue).
  - Support per-patient delivery date and grouped/bulk date selection.
  - Add collapsible per-month team/member overrides for the current dispatch session.
  - Display proposal results with before/after monthly and target-year load, travel times, manual "Changer d'équipe", and **"Valider la répartition"** (persists `assignedTeamId` to IndexedDB).
- **Verification**:
  - End-to-end manual walkthrough of adding patients (individual + grouped dates), calculating, moving, and validating.
  - `task check` passes.

### [x] Slice 4 — Secondary Calendar View & Legacy Cohort Removal
- **Scope**:
  - Build the secondary **Calendrier** view showing resulting dispatches by year/month and team load summaries.
  - Allow manually adding, assigning, reassigning, unassigning, or removing patients inside a month (seeding/adjusting existing load).
  - Remove legacy cohort splitting UI, `web/src/periods.ts`, `web/tests/periods.test.ts`, and obsolete `db.runs` / `CohortTeamOverride` code.
- **Verification**:
  - `task check` passes with no unused cohort code remaining.

### [x] Slice 5 — Documentation
- **Scope**:
  - Update `docs/README.fr.md`, `docs/traitement-des-donnees.md`, `README.md`, and `AGENTS.md` to reflect the patient-first workflow, local persistence of validated assignments & delivery dates, and unchanged Google Routes data boundaries.
- **Verification**:
  - Docs match implemented behavior and privacy boundaries.
