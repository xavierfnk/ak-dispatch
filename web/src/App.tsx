import { useEffect, useMemo, useRef, useState } from "react";
import { db, emptySettings } from "./db";
import { GoogleApiKeySettings } from "./GoogleApiKeySettings";
import { syntheticDemo } from "./sample";
import { movePreservesPEC } from "./pec";
import { parseBackup } from "./backup";
import { confirmAction } from "./confirm";
import { getGoogleApiKey } from "./apiKey";
import { calculatePlan } from "./dispatch/calculate";
import { deliveryMonth, deliveryYear, isValidIsoDate, recalculateAfterMove } from "./dispatch/scoring";
import { computeStats, type StatsParityFilter, type StatsPecFilter, type StatsStatusFilter } from "./stats";
import type { CalculateResponse } from "./response";
import { DEFAULT_TRAVEL_MODE, type AppSettings, type CalculateRequest, type LocationFields, type Member, type MonthTeamOverride, type Parity, type Patient, type Team, type TeamPeriodLoad, type TravelMode } from "./types";

const newId = () => crypto.randomUUID();
const dispatchIcon = new URL("./dispatch.svg", import.meta.url).href;
const newToken = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;
const MONTHS = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
const SHORT_MONTHS = ["Jan", "Fév", "Mar", "Avr", "Mai", "Juin", "Juil", "Août", "Sep", "Oct", "Nov", "Déc"];

function percentLabel(part: number, total: number) {
  return total > 0 ? `${Math.round((part / total) * 100)} %` : "—";
}

interface SessionTeamOverride {
  enabled?: boolean;
  minPatients?: number | null;
  maxPatients?: number | null;
  disabledMemberIds?: string[];
}

function monthNow() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

function monthLabel(value: string) {
  const [year, month] = value.split("-").map(Number);
  return new Date(year, month - 1).toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
}

const FIXED_WEIGHTS: CalculateRequest["settings"]["weights"] = { capacity: 0.8, geography: 0.15, parity: 0.05 };

function numericInput(value: string): number | null {
  return value.trim() === "" ? null : Number(value);
}

function locationInput(value: LocationFields, subject: string): CalculateRequest["patients"][number]["location"] {
  if (value.placeId) return { placeId: value.placeId };
  const address = value.address?.trim();
  if (!address) throw new Error(`Saisissez une adresse pour ${subject}.`);
  return { address };
}

function effectiveCapacity(override: SessionTeamOverride | undefined, team: Team, key: "minPatients" | "maxPatients") {
  return override && Object.prototype.hasOwnProperty.call(override, key) ? override[key] ?? null : team[key];
}

function matchPercent(value: number) {
  return `${value.toLocaleString("fr-FR", { maximumFractionDigits: 0 })} %`;
}

function parityLabel(value: Patient["parity"] | undefined) {
  return value === "primiparous" ? "Primipare" : value === "multiparous" ? "Multipare" : "—";
}

function travelModeLabel(value: string) {
  return ({
    BICYCLE: "À vélo",
    TRANSIT: "Transports en commun",
    DRIVE: "En voiture",
    STRAIGHT_LINE: "Simulation en ligne droite",
  } as Record<string, string>)[value] ?? value;
}

function minutes(seconds: number) {
  return `${Math.round(seconds / 60).toLocaleString("fr-FR")} min`;
}

function label(value: string) {
  return value.trim() || "Sans nom";
}

function statusLabel(status: string) {
  return ({
    optimal: "Proposition prête",
    feasible: "Proposition à vérifier",
    infeasible: "Aucune proposition possible",
    needs_review: "Vérification nécessaire",
  } as Record<string, string>)[status] ?? "À vérifier";
}

function statusMessage(status: string) {
  return ({
    optimal: "Voici une proposition de répartition. Vérifiez-la avant de la valider.",
    feasible: "Une proposition est disponible. Vérifiez-la avant de la valider.",
    infeasible: "Aucune répartition ne respecte les capacités et l’équilibre PEC 100 %. Modifiez les données et réessayez.",
    needs_review: "Certaines informations doivent être vérifiées avant de proposer une répartition.",
  } as Record<string, string>)[status] ?? "Vérifiez les informations saisies.";
}

interface DispatchProposal {
  createdAt: string;
  inputKey: string;
  patientIdByToken: Record<string, string>;
  teamIdByToken: Record<string, string>;
  patientNames: Record<string, string>;
  patientDates: Record<string, string>;
  patientParities: Record<string, Parity>;
  patientPEC100: Record<string, boolean>;
  teamNames: Record<string, string>;
  teamMemberIds: Record<string, string[]>;
  memberNames: Record<string, string>;
  existingYearlyPecByYear: Record<string, Record<string, number>>;
  disabledMonthsByTeamToken: Record<string, string[]>;
  result: CalculateResponse;
}

function formatDate(value: string) {
  if (!isValidIsoDate(value)) return value || "—";
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, month - 1, day).toLocaleDateString("fr-FR");
}

function dispatchRouteInputKey(
  unassigned: Patient[],
  teams: Team[],
  overrides: Record<string, Record<string, SessionTeamOverride>>,
  months: string[],
  existingMonthly: Map<string, Record<string, number>>,
  existingYearly: Map<string, Record<string, TeamPeriodLoad>>,
  birthCentre?: LocationFields,
) {
  const activeOverrides: Record<string, Record<string, SessionTeamOverride>> = {};
  for (const month of months) {
    if (overrides[month]) activeOverrides[month] = overrides[month];
  }
  return JSON.stringify({
    patients: unassigned.map(({ selectedAddress: _label, ...patient }) => patient),
    teams: teams.map(({ members, ...team }) => ({
      ...team,
      members: members.map(({ selectedAddress: _label, ...member }) => member),
      existingMonthly: existingMonthly.get(team.id) ?? {},
      existingYearly: existingYearly.get(team.id) ?? {},
    })),
    overrides: activeOverrides,
    ...(birthCentre?.placeId || birthCentre?.address?.trim() ? { birthCentre: locationInput(birthCentre, "la maison de naissance") } : {}),
  });
}

function canMoveDispatchPatient(
  currentProposal: DispatchProposal,
  patientToken: string,
  targetTeamToken: string,
): boolean {
  const current = currentProposal.result.assignments.find((assignment) => assignment.patientId === patientToken);
  if (!current || current.teamId === targetTeamToken) return false;
  const date = currentProposal.patientDates[patientToken];
  if (!date || !isValidIsoDate(date)) return false;
  const month = deliveryMonth(date);
  const year = deliveryYear(date);
  if (currentProposal.disabledMonthsByTeamToken[targetTeamToken]?.includes(month)) return false;
  const targetTeam = currentProposal.result.teams.find((team) => team.teamId === targetTeamToken);
  const targetMonth = targetTeam?.monthlyLoads?.find((entry) => entry.month === month);
  if (!targetMonth || targetMonth.existingCount + targetMonth.assignedCount + 1 > targetMonth.maxPatients) return false;
  const sameYearAssignments = currentProposal.result.assignments.filter(
    (assignment) => deliveryYear(currentProposal.patientDates[assignment.patientId] ?? "") === year,
  );
  const yearRun = {
    patientPEC100: currentProposal.patientPEC100,
    result: { teams: currentProposal.result.teams, assignments: sameYearAssignments },
  };
  return movePreservesPEC(yearRun, patientToken, targetTeamToken, currentProposal.existingYearlyPecByYear[year]);
}

export default function App() {
  const [ready, setReady] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [teams, setTeams] = useState<Team[]>([]);
  const [patients, setPatients] = useState<Patient[]>([]);
  const [settings, setSettings] = useState<AppSettings>(emptySettings);
  const [settingsSaveError, setSettingsSaveError] = useState<string | null>(null);
  const [calendarYear, setCalendarYear] = useState(() => new Date().getFullYear());
  const [selectedMonth, setSelectedMonth] = useState("");
  const [calendarTeamId, setCalendarTeamId] = useState("");
  const [statsStartMonth, setStatsStartMonth] = useState(1);
  const [statsEndMonth, setStatsEndMonth] = useState(12);
  const [statsTeamId, setStatsTeamId] = useState("");
  const [statsStatus, setStatsStatus] = useState<StatsStatusFilter>("all");
  const [statsParity, setStatsParity] = useState<StatsParityFilter>("all");
  const [statsPec, setStatsPec] = useState<StatsPecFilter>("all");
  const [teamSaveError, setTeamSaveError] = useState<{ teamId: string; message: string } | null>(null);
  const monthHeading = useRef<HTMLHeadingElement>(null);
  const lastMonth = useRef("");
  const [activeTab, setActiveTab] = useState<"dispatch" | "calendar" | "stats" | "configuration">("dispatch");
  const [groupDate, setGroupDate] = useState("");
  const [selectedPatientIds, setSelectedPatientIds] = useState<Set<string>>(() => new Set());
  const [monthOverrides, setMonthOverrides] = useState<Record<string, Record<string, SessionTeamOverride>>>({});
  const [proposal, setProposal] = useState<DispatchProposal | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [calculationError, setCalculationError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [movePatientId, setMovePatientId] = useState("");
  const [moveTargetTeamId, setMoveTargetTeamId] = useState("");
  const [scorePatientId, setScorePatientId] = useState("");
  const [googleKeyConfigured, setGoogleKeyConfigured] = useState(() => Boolean(getGoogleApiKey()));
  const [importMode, setImportMode] = useState<"merge" | "replace">("merge");
  const [importing, setImporting] = useState(false);
  const importDialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    let mounted = true;
    async function load() {
      try {
        const [savedTeams, savedPatients, savedSettings] = await Promise.all([
          db.teams.toArray(),
          db.patients.toArray(),
          db.settings.get("default"),
        ]);
        if (savedSettings && Object.prototype.hasOwnProperty.call(savedSettings, "profile")) await db.settings.put(emptySettings);
        if (mounted) {
          setTeams(savedTeams);
          setPatients(savedPatients);
          setSettings(savedSettings && !Object.prototype.hasOwnProperty.call(savedSettings, "profile") ? savedSettings : emptySettings);
        }
      } catch {
        if (mounted) setBootError("Impossible d’ouvrir les données enregistrées sur cet appareil.");
      } finally {
        if (mounted) setReady(true);
      }
    }
    void load();
    return () => { mounted = false; };
  }, []);

  const unassignedPatients = useMemo(
    () => patients.filter((patient) => patient.assignedTeamId === null),
    [patients],
  );
  const selectedUnassignedCount = useMemo(
    () => unassignedPatients.filter((patient) => selectedPatientIds.has(patient.id)).length,
    [unassignedPatients, selectedPatientIds],
  );
  const dispatchMonths = useMemo(
    () => [...new Set(
      unassignedPatients
        .map((patient) => patient.expectedDeliveryDate)
        .filter(isValidIsoDate)
        .map(deliveryMonth),
    )].sort(),
    [unassignedPatients],
  );
  const existingLoads = useMemo(() => {
    const monthly = new Map<string, Record<string, number>>();
    const yearly = new Map<string, Record<string, TeamPeriodLoad>>();
    for (const patient of patients) {
      if (!patient.assignedTeamId || !isValidIsoDate(patient.expectedDeliveryDate)) continue;
      const teamId = patient.assignedTeamId;
      const month = deliveryMonth(patient.expectedDeliveryDate);
      const year = deliveryYear(patient.expectedDeliveryDate);

      let teamMonthly = monthly.get(teamId);
      if (!teamMonthly) { teamMonthly = {}; monthly.set(teamId, teamMonthly); }
      teamMonthly[month] = (teamMonthly[month] ?? 0) + 1;

      let teamYearly = yearly.get(teamId);
      if (!teamYearly) { teamYearly = {}; yearly.set(teamId, teamYearly); }
      const yearLoad = teamYearly[year] ?? { assignedCount: 0, primiparousCount: 0, multiparousCount: 0, pec100Count: 0 };
      yearLoad.assignedCount++;
      if (patient.parity === "primiparous") yearLoad.primiparousCount = (yearLoad.primiparousCount ?? 0) + 1;
      else if (patient.parity === "multiparous") yearLoad.multiparousCount = (yearLoad.multiparousCount ?? 0) + 1;
      if (patient.eligiblePec100) yearLoad.pec100Count = (yearLoad.pec100Count ?? 0) + 1;
      teamYearly[year] = yearLoad;
    }
    return { monthly, yearly };
  }, [patients]);
  const dispatchInputKey = useMemo(
    () => dispatchRouteInputKey(unassignedPatients, teams, monthOverrides, dispatchMonths, existingLoads.monthly, existingLoads.yearly, settings.birthCentre),
    [unassignedPatients, teams, monthOverrides, dispatchMonths, existingLoads, settings.birthCentre],
  );
  const staleProposal = Boolean(proposal && proposal.inputKey !== dispatchInputKey);
  const selectedCalendarTeam = useMemo(
    () => teams.find((team) => team.id === calendarTeamId) ?? null,
    [teams, calendarTeamId],
  );
  const selectedStatsTeam = useMemo(
    () => teams.find((team) => team.id === statsTeamId) ?? null,
    [teams, statsTeamId],
  );
  const periodStats = useMemo(
    () => computeStats(patients, teams, {
      year: calendarYear,
      startMonth: statsStartMonth,
      endMonth: statsEndMonth,
      teamId: statsStatus === "unassigned" ? "" : (selectedStatsTeam?.id ?? ""),
      status: statsStatus,
      parity: statsParity,
      pec: statsPec,
    }),
    [patients, teams, calendarYear, statsStartMonth, statsEndMonth, selectedStatsTeam, statsStatus, statsParity, statsPec],
  );
  const hasCustomStatsFilters = statsStartMonth !== 1
    || statsEndMonth !== 12
    || statsTeamId !== ""
    || statsStatus !== "all"
    || statsParity !== "all"
    || statsPec !== "all";
  const calendarMonthPatients = useMemo(
    () => selectedMonth
      ? patients.filter((patient) => (
        isValidIsoDate(patient.expectedDeliveryDate)
        && deliveryMonth(patient.expectedDeliveryDate) === selectedMonth
        && (!selectedCalendarTeam || patient.assignedTeamId === selectedCalendarTeam.id)
      ))
      : [],
    [patients, selectedMonth, selectedCalendarTeam],
  );

  useEffect(() => { setCalculationError(null); }, [activeTab]);

  useEffect(() => {
    if (activeTab !== "calendar") return;
    if (selectedMonth) monthHeading.current?.focus();
    else if (lastMonth.current) document.getElementById(`month-${lastMonth.current}`)?.focus();
  }, [activeTab, selectedMonth]);

  useEffect(() => {
    if (staleProposal) {
      setMovePatientId("");
      setMoveTargetTeamId("");
    }
  }, [staleProposal]);

  function runStorageAction(action: () => Promise<unknown>) {
    void action().catch(() => setError("L’opération n’a pas abouti. Réessayez."));
  }

  function saveTeam(next: Team) {
    setTeams((current) => current.map((team) => team.id === next.id ? next : team));
    void db.teams.put(next)
      .then(() => setTeamSaveError((current) => current?.teamId === next.id ? null : current))
      .catch(() => setTeamSaveError({ teamId: next.id, message: "La modification n’a pas pu être enregistrée. Vérifiez l’espace disponible. Modifiez à nouveau le champ pour réessayer." }));
  }

  function saveBirthCentre(patch: Partial<LocationFields>) {
    const next = { ...settings, birthCentre: { ...settings.birthCentre, ...patch } };
    setSettings(next);
    void db.settings.put(next)
      .then(() => setSettingsSaveError(null))
      .catch(() => setSettingsSaveError("L’adresse n’a pas pu être enregistrée. Modifiez à nouveau le champ pour réessayer."));
  }

  async function loadDemo() {
    const demo = syntheticDemo();
    await db.transaction("rw", db.teams, db.patients, async () => {
      await db.teams.bulkAdd(demo.teams);
      await db.patients.bulkAdd(demo.patients);
    });
    setTeams(demo.teams);
    setPatients(demo.patients);
    setProposal(null);
    setMonthOverrides({});
    setSelectedPatientIds(new Set());
    setCalendarTeamId("");
    setStatsTeamId("");
    setActiveTab("dispatch");
    setError(null);
    setNotice("Exemple fictif chargé.");
  }

  async function addTeam() {
    const team: Team = {
      id: newId(), name: `Équipe ${String.fromCharCode(65 + (teams.length % 26))}`,
      members: [{ id: newId(), name: "Nouvelle sage-femme", address: "", placeId: "", travelMode: DEFAULT_TRAVEL_MODE }],
      minPatients: null,
      maxPatients: null,
    };
    await db.teams.add(team);
    setTeams((current) => [...current, team]);
  }

  async function deleteTeam(team: Team) {
    if (!(await confirmAction(`Supprimer ${label(team.name)} ? Les patientes déjà attribuées à cette équipe repasseront en attente.`))) return;
    await db.transaction("rw", db.teams, db.patients, async () => {
      await db.teams.delete(team.id);
      await db.patients.where("assignedTeamId").equals(team.id).modify({ assignedTeamId: null });
    });
    setTeams((current) => current.filter((item) => item.id !== team.id));
    setPatients((current) => current.map((patient) => patient.assignedTeamId === team.id ? { ...patient, assignedTeamId: null } : patient));
    if (calendarTeamId === team.id) setCalendarTeamId("");
    if (statsTeamId === team.id) setStatsTeamId("");
  }

  function addMember(team: Team) {
    saveTeam({
      ...team,
      members: [...team.members, { id: newId(), name: "Nouvelle sage-femme", address: "", placeId: "", travelMode: DEFAULT_TRAVEL_MODE }],
    });
  }

  function updateMember(team: Team, memberId: string, patch: Partial<Member>) {
    saveTeam({ ...team, members: team.members.map((member) => member.id === memberId ? { ...member, ...patch } : member) });
  }

  async function removeMember(team: Team, memberId: string) {
    const member = team.members.find((item) => item.id === memberId);
    if (team.members.length < 2 || !member || !(await confirmAction(`Retirer ${label(member.name)} de ${label(team.name)} ?`))) return;
    saveTeam({ ...team, members: team.members.filter((member) => member.id !== memberId) });
  }

  function updateCapacity(teamId: string, key: "minPatients" | "maxPatients", value: number | null) {
    const team = teams.find((item) => item.id === teamId);
    if (team) saveTeam({ ...team, [key]: value });
  }

  async function addUnassignedPatient() {
    const patient: Patient = {
      id: newId(),
      name: "",
      address: "",
      placeId: "",
      parity: "",
      eligiblePec100: false,
      expectedDeliveryDate: isValidIsoDate(groupDate) ? groupDate : "",
      assignedTeamId: null,
    };
    await db.patients.add(patient);
    setPatients((current) => [...current, patient]);
  }

  async function addCalendarPatient() {
    if (!selectedMonth) return;
    const patient: Patient = {
      id: newId(),
      name: "",
      address: "",
      placeId: "",
      parity: "",
      eligiblePec100: false,
      expectedDeliveryDate: `${selectedMonth}-01`,
      assignedTeamId: selectedCalendarTeam?.id ?? teams[0]?.id ?? null,
    };
    await db.patients.add(patient);
    setPatients((current) => [...current, patient]);
  }

  function updatePatient(patientId: string, patch: Partial<Patient>) {
    let updated: Patient | undefined;
    setPatients((current) => current.map((patient) => {
      if (patient.id !== patientId) return patient;
      updated = { ...patient, ...patch };
      return updated;
    }));
    if (updated) {
      void db.patients.put(updated).catch(() => setError("La modification n’a pas pu être enregistrée."));
    }
  }

  async function removePatient(patient: Patient) {
    const prompt = patient.assignedTeamId
      ? `Supprimer ${label(patient.name)} du calendrier ?`
      : `Retirer ${label(patient.name)} de la liste d’attente ?`;
    if (!(await confirmAction(prompt))) return;
    await db.patients.delete(patient.id);
    setPatients((current) => current.filter((item) => item.id !== patient.id));
    setSelectedPatientIds((current) => {
      if (!current.has(patient.id)) return current;
      const next = new Set(current);
      next.delete(patient.id);
      return next;
    });
  }

  function togglePatientSelection(patientId: string, checked: boolean) {
    setSelectedPatientIds((current) => {
      const next = new Set(current);
      if (checked) next.add(patientId);
      else next.delete(patientId);
      return next;
    });
  }

  function toggleAllUnassignedPatients(checked: boolean) {
    setSelectedPatientIds(checked ? new Set(unassignedPatients.map((patient) => patient.id)) : new Set());
  }

  async function applyGroupDate() {
    if (!isValidIsoDate(groupDate) || unassignedPatients.length === 0) return;
    const targets = selectedUnassignedCount > 0
      ? unassignedPatients.filter((patient) => selectedPatientIds.has(patient.id))
      : unassignedPatients;
    const targetIds = new Set(targets.map((patient) => patient.id));
    const updatedTargets = targets.map((patient) => ({ ...patient, expectedDeliveryDate: groupDate }));
    await db.patients.bulkPut(updatedTargets);
    setPatients((current) => current.map((patient) => targetIds.has(patient.id) ? { ...patient, expectedDeliveryDate: groupDate } : patient));
    setError(null);
    setNotice(`Date prévue (${formatDate(groupDate)}) appliquée à ${updatedTargets.length} ${updatedTargets.length === 1 ? "patiente" : "patientes"}.`);
  }

  function updateMonthTeamOverride(month: string, teamId: string, patch: SessionTeamOverride) {
    setMonthOverrides((current) => ({
      ...current,
      [month]: {
        ...current[month],
        [teamId]: { ...current[month]?.[teamId], ...patch },
      },
    }));
  }

  function resetMonthCapacity(month: string, teamId: string) {
    setMonthOverrides((current) => {
      const override = { ...current[month]?.[teamId] };
      delete override.minPatients;
      delete override.maxPatients;
      return { ...current, [month]: { ...current[month], [teamId]: override } };
    });
  }

  function toggleMonthMember(month: string, team: Team, memberId: string, enabled: boolean) {
    const disabledMemberIds = new Set(monthOverrides[month]?.[team.id]?.disabledMemberIds ?? []);
    if (enabled) disabledMemberIds.delete(memberId);
    else disabledMemberIds.add(memberId);
    updateMonthTeamOverride(month, team.id, { disabledMemberIds: [...disabledMemberIds] });
  }

  async function calculateDispatch() {
    if (!googleKeyConfigured) {
      setCalculationError("Ajoutez votre clé Google Maps dans Configuration avant de calculer les trajets.");
      return;
    }
    setCalculationError(null);
    setError(null);
    setNotice(null);
    setRunning(true);
    try {
      if (unassignedPatients.length === 0) throw new Error("Ajoutez au moins une patiente à répartir.");
      if (teams.length === 0) throw new Error("Ajoutez d’abord des équipes dans Configuration.");

      const patientIdByToken: Record<string, string> = {};
      const teamIdByToken: Record<string, string> = {};
      const patientNames: Record<string, string> = {};
      const patientDates: Record<string, string> = {};
      const patientParities: Record<string, Parity> = {};
      const patientPEC100: Record<string, boolean> = {};
      const teamNames: Record<string, string> = {};
      const teamMemberIds: Record<string, string[]> = {};
      const memberNames: Record<string, string> = {};
      const existingYearlyPecByYear: Record<string, Record<string, number>> = {};
      const disabledMonthsByTeamToken: Record<string, string[]> = {};

      const requestPatients = unassignedPatients.map((patient) => {
        if (!isValidIsoDate(patient.expectedDeliveryDate)) {
          throw new Error(`Saisissez une date prévue valide pour ${label(patient.name)}.`);
        }
        if (!patient.parity) throw new Error(`Choisissez la parité de ${label(patient.name)}.`);
        const token = newToken("p");
        patientIdByToken[token] = patient.id;
        patientNames[token] = label(patient.name);
        patientDates[token] = patient.expectedDeliveryDate;
        patientParities[token] = patient.parity;
        patientPEC100[token] = Boolean(patient.eligiblePec100);
        return {
          id: token,
          expectedDeliveryDate: patient.expectedDeliveryDate,
          location: locationInput(patient, label(patient.name)),
          parity: patient.parity,
          eligiblePec100: Boolean(patient.eligiblePec100),
        };
      });

      const batchMonths = [...new Set(requestPatients.map((patient) => deliveryMonth(patient.expectedDeliveryDate)))].sort();
      const batchYears = [...new Set(requestPatients.map((patient) => deliveryYear(patient.expectedDeliveryDate)))].sort();
      for (const year of batchYears) existingYearlyPecByYear[year] = {};

      const enabledTeamsPerMonth = new Map<string, number>(batchMonths.map((month) => [month, 0]));
      const requestTeams = teams.map((team) => {
        if (team.minPatients === null || team.minPatients === undefined || team.maxPatients === null || team.maxPatients === undefined) {
          throw new Error(`Saisissez une capacité minimale et maximale pour ${label(team.name)}.`);
        }
        if (!Number.isInteger(team.minPatients) || !Number.isInteger(team.maxPatients) || team.minPatients < 0 || team.maxPatients < team.minPatients) {
          throw new Error(`Vérifiez les capacités de ${label(team.name)}.`);
        }
        if (team.members.length === 0) throw new Error(`Ajoutez au moins une sage-femme pour ${label(team.name)}.`);

        const token = newToken("t");
        teamIdByToken[token] = team.id;
        teamNames[token] = label(team.name);

        const memberTokenById = new Map<string, string>();
        const members = team.members.map((member) => {
          const memberToken = newToken("m");
          memberTokenById.set(member.id, memberToken);
          memberNames[memberToken] = label(member.name);
          return {
            id: memberToken,
            location: locationInput(member, label(member.name)),
            travelMode: member.travelMode ?? DEFAULT_TRAVEL_MODE,
          };
        });
        teamMemberIds[token] = members.map((member) => member.id);

        const existingMonthlyLoads: Record<string, number> = {};
        const teamMonthly = existingLoads.monthly.get(team.id);
        for (const month of batchMonths) {
          const count = teamMonthly?.[month] ?? 0;
          if (count > 0) existingMonthlyLoads[month] = count;
        }

        const existingYearlyLoads: Record<string, TeamPeriodLoad> = {};
        const teamYearly = existingLoads.yearly.get(team.id);
        for (const year of batchYears) {
          const load = teamYearly?.[year];
          existingYearlyPecByYear[year][token] = load?.pec100Count ?? 0;
          if (load && load.assignedCount > 0) existingYearlyLoads[year] = { ...load };
        }

        const requestMonthOverrides: Record<string, MonthTeamOverride> = {};
        const disabledMonths: string[] = [];
        for (const month of batchMonths) {
          const override = monthOverrides[month]?.[team.id];
          const enabled = override?.enabled !== false;
          if (enabled) {
            enabledTeamsPerMonth.set(month, (enabledTeamsPerMonth.get(month) ?? 0) + 1);
          } else {
            disabledMonths.push(month);
          }
          if (!override) continue;
          const minOverride = Object.prototype.hasOwnProperty.call(override, "minPatients") ? override.minPatients : undefined;
          const maxOverride = Object.prototype.hasOwnProperty.call(override, "maxPatients") ? override.maxPatients : undefined;
          const effMin = minOverride !== undefined ? minOverride : team.minPatients;
          const effMax = maxOverride !== undefined ? maxOverride : team.maxPatients;
          if (effMin === null || effMax === null || !Number.isInteger(effMin) || !Number.isInteger(effMax) || effMin < 0 || effMax < effMin) {
            throw new Error(`Vérifiez les capacités de ${label(team.name)} pour ${monthLabel(month)}.`);
          }
          const disabledTokens = (override.disabledMemberIds ?? [])
            .map((memberId) => memberTokenById.get(memberId))
            .filter((memberToken): memberToken is string => Boolean(memberToken));
          if (enabled && disabledTokens.length >= members.length) {
            throw new Error(`Activez au moins une sage-femme pour ${label(team.name)} (${monthLabel(month)}).`);
          }
          requestMonthOverrides[month] = {
            ...(override.enabled !== undefined ? { enabled: override.enabled } : {}),
            ...(minOverride !== undefined && minOverride !== null ? { minPatients: minOverride } : {}),
            ...(maxOverride !== undefined && maxOverride !== null ? { maxPatients: maxOverride } : {}),
            ...(disabledTokens.length > 0 ? { disabledMemberIds: disabledTokens } : {}),
          };
        }
        if (disabledMonths.length > 0) disabledMonthsByTeamToken[token] = disabledMonths;

        return {
          id: token,
          minPatients: team.minPatients,
          maxPatients: team.maxPatients,
          members,
          ...(Object.keys(existingMonthlyLoads).length > 0 ? { existingMonthlyLoads } : {}),
          ...(Object.keys(existingYearlyLoads).length > 0 ? { existingYearlyLoads } : {}),
          ...(Object.keys(requestMonthOverrides).length > 0 ? { monthOverrides: requestMonthOverrides } : {}),
        };
      });

      for (const [month, count] of enabledTeamsPerMonth.entries()) {
        if (count === 0) throw new Error(`Activez au moins une équipe pour ${monthLabel(month)}.`);
      }

      const body: CalculateRequest = {
        requestId: newToken("r"),
        patients: requestPatients,
        teams: requestTeams,
        settings: {
          weights: FIXED_WEIGHTS,
          referenceTravelTimeMinutes: 30,
          ...(settings.birthCentre?.placeId || settings.birthCentre?.address?.trim()
            ? { birthCentre: locationInput(settings.birthCentre, "la maison de naissance") } : {}),
        },
      };

      const result = await calculatePlan(body, getGoogleApiKey());
      setProposal({
        createdAt: new Date().toISOString(),
        inputKey: dispatchInputKey,
        patientIdByToken,
        teamIdByToken,
        patientNames,
        patientDates,
        patientParities,
        patientPEC100,
        teamNames,
        teamMemberIds,
        memberNames,
        existingYearlyPecByYear,
        disabledMonthsByTeamToken,
        result,
      });
      setMovePatientId("");
      setMoveTargetTeamId("");
      setScorePatientId("");
      setNotice("Proposition calculée en mémoire. Les temps de trajet Google ne sont ni enregistrés ni exportés. Vérifiez la proposition avant de la valider.");
    } catch (cause) {
      setCalculationError(cause instanceof Error ? cause.message : "Le calcul n’a pas abouti. Réessayez.");
    } finally {
      setRunning(false);
    }
  }

  function confirmDispatchMove(patientToken: string, targetTeamToken: string) {
    if (!proposal || staleProposal) return;
    if (!canMoveDispatchPatient(proposal, patientToken, targetTeamToken)) {
      setError("Ce déplacement ne respecterait pas la capacité maximale mensuelle, l’activation de l’équipe ou l’équilibre PEC 100 %.");
      return;
    }
    const assignments = proposal.result.assignments.map((assignment) =>
      assignment.patientId === patientToken ? { ...assignment, teamId: targetTeamToken } : assignment,
    );
    const updatedResult = recalculateAfterMove(
      proposal.result,
      proposal.patientParities,
      assignments,
      true,
      { dates: proposal.patientDates, pec100: proposal.patientPEC100 },
    );
    setProposal({ ...proposal, result: updatedResult });
    setMovePatientId("");
    setMoveTargetTeamId("");
    setError(null);
    setNotice(`${proposal.patientNames[patientToken] ?? "La patiente"} a été déplacée vers ${proposal.teamNames[targetTeamToken] ?? "l’équipe choisie"}.`);
  }

  async function validateDispatch() {
    if (!proposal || staleProposal || proposal.result.assignments.length === 0) return;
    if (proposal.result.resultStatus === "infeasible" || proposal.result.resultStatus === "needs_review") return;
    const count = proposal.result.assignments.length;
    if (!(await confirmAction(`Valider la répartition de ${count} ${count === 1 ? "patiente" : "patientes"} ? Les attributions d’équipe seront enregistrées sur cet appareil. Les temps de trajet Google ne seront pas conservés.`))) return;

    const assignedTeamByPatientId = new Map<string, string>();
    for (const assignment of proposal.result.assignments) {
      const realPatientId = proposal.patientIdByToken[assignment.patientId];
      const realTeamId = proposal.teamIdByToken[assignment.teamId];
      if (realPatientId && realTeamId) assignedTeamByPatientId.set(realPatientId, realTeamId);
    }

    await db.transaction("rw", db.patients, async () => {
      for (const [patientId, teamId] of assignedTeamByPatientId.entries()) {
        await db.patients.update(patientId, { assignedTeamId: teamId });
      }
    });

    setPatients((current) => current.map((patient) => {
      const assignedTeamId = assignedTeamByPatientId.get(patient.id);
      return assignedTeamId ? { ...patient, assignedTeamId } : patient;
    }));
    setSelectedPatientIds((current) => {
      const next = new Set(current);
      for (const patientId of assignedTeamByPatientId.keys()) next.delete(patientId);
      return next;
    });
    setProposal(null);
    setMovePatientId("");
    setMoveTargetTeamId("");
    setScorePatientId("");
    setError(null);
    setNotice(`Répartition validée et enregistrée pour ${assignedTeamByPatientId.size} ${assignedTeamByPatientId.size === 1 ? "patiente" : "patientes"}.`);
  }

  async function exportData() {
    if (!(await confirmAction("Le fichier contient les données saisies. Il ne contient pas les résultats Google temporaires. Conservez le fichier dans un endroit sûr."))) return;
    const [savedTeams, savedPatients, savedSettings] = await Promise.all([
      db.teams.toArray(), db.patients.toArray(), db.settings.toArray(),
    ]);
    const data = {
      format: "patient-dispatch-planner",
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      data: { teams: savedTeams, patients: savedPatients, settings: savedSettings },
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `repartition-patientes-${monthNow()}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function importData(file: File, mode: "merge" | "replace") {
    setError(null);
    setNotice(null);
    setImporting(true);
    try {
      let data: ReturnType<typeof parseBackup>;
      try {
        data = parseBackup(await file.text());
      } catch {
        setError("Fichier invalide ou incompatible. Aucune donnée n’a été modifiée.");
        return;
      }
      if (mode === "replace" && !(await confirmAction("Remplacer toutes les équipes et patientes par les données du fichier ? Les données actuelles seront définitivement supprimées. La clé Google Maps restera dans ce navigateur."))) return;
      await db.transaction("rw", db.teams, db.patients, db.cohorts, db.settings, db.runs, async () => {
        if (mode === "replace") {
          await Promise.all([db.teams.clear(), db.patients.clear(), db.cohorts.clear(), db.settings.clear(), db.runs.clear()]);
        }
        for (const [table, records] of [[db.teams, data.teams], [db.patients, data.patients], [db.settings, data.settings]] as const) {
          for (const record of records) {
            if (mode === "replace" || !(await table.get(record.id))) await table.add(record as never);
          }
        }
      });
      const [savedTeams, savedPatients, savedSettings] = await Promise.all([
        db.teams.toArray(),
        db.patients.toArray(),
        db.settings.get("default"),
      ]);
      setTeams(savedTeams);
      setPatients(savedPatients);
      setSettings(savedSettings ?? emptySettings);
      setSettingsSaveError(null);
      setProposal(null);
      setMonthOverrides({});
      setSelectedPatientIds(new Set());
      setSelectedMonth("");
      setTeamSaveError(null);
      setNotice(mode === "merge" ? "Données importées. Les éléments existants ayant le même identifiant ont été conservés." : "Données remplacées par le contenu du fichier.");
    } catch {
      setError("L’import n’a pas abouti. Réessayez.");
    } finally {
      setImporting(false);
    }
  }

  async function clearAllData() {
    if (!(await confirmAction("Supprimer définitivement toutes les équipes, patientes et propositions ? La clé Google Maps restera dans ce navigateur ; supprimez-la séparément dans Configuration."))) return;
    await db.transaction("rw", db.teams, db.patients, db.cohorts, db.settings, db.runs, async () => {
      await Promise.all([db.teams.clear(), db.patients.clear(), db.cohorts.clear(), db.settings.clear(), db.runs.clear()]);
      await db.settings.put(emptySettings);
    });
    setTeams([]);
    setPatients([]);
    setSettings(emptySettings);
    setSettingsSaveError(null);
    setProposal(null);
    setMonthOverrides({});
    setSelectedPatientIds(new Set());
    setActiveTab("dispatch");
    setSelectedMonth("");
    setCalendarTeamId("");
    setStatsTeamId("");
    setNotice("Les équipes, patientes et propositions ont été supprimées. La clé Google Maps reste dans ce navigateur et peut être supprimée dans Configuration.");
  }

  if (!ready) return <main className="loading">Ouverture…</main>;
  if (bootError) return <main className="loading error-text">{bootError}</main>;

  return (
    <div className="app-shell">
      <header className="topbar">
        <button className="brand" type="button" disabled={importing} aria-label="Accueil — Répartition des patientes" onClick={() => { setActiveTab("dispatch"); setSelectedMonth(""); }}>
          <span className="brand-mark" aria-hidden="true"><img src={dispatchIcon} width="32" height="32" alt="" /></span>
          <span><strong>Répartition des patientes</strong><small>Maisons de naissance · Répartition des nouvelles patientes</small></span>
        </button>
        <div className="topbar-actions">
          <button className={`settings-button ${activeTab === "calendar" ? "is-active" : ""}`} type="button" disabled={importing} aria-label="Calendrier" aria-current={activeTab === "calendar" ? "page" : undefined} title="Calendrier" onClick={() => { setActiveTab("calendar"); setSelectedMonth(""); }}>
            <span aria-hidden="true">📅</span><span>Calendrier</span>
          </button>
          <button className={`settings-button ${activeTab === "stats" ? "is-active" : ""}`} type="button" disabled={importing} aria-label="Statistiques" aria-current={activeTab === "stats" ? "page" : undefined} title="Statistiques" onClick={() => setActiveTab("stats")}>
            <span aria-hidden="true">📊</span><span>Statistiques</span>
          </button>
          <button className={`settings-button ${activeTab === "configuration" ? "is-active" : ""}`} type="button" disabled={importing} aria-label="Configuration" aria-current={activeTab === "configuration" ? "page" : undefined} title="Configuration" onClick={() => setActiveTab("configuration")}>
            <span aria-hidden="true">⚙</span><span>Configuration</span>
          </button>
        </div>
      </header>

      {activeTab === "dispatch" && (
        <section className="welcome" aria-label="Répartition des patientes">
          <div className="welcome-inner">
            <p className="welcome-description">Saisissez les nouvelles patientes à répartir, puis préparez une proposition en tenant compte de la charge existante.</p>
          </div>
          <svg className="welcome-wave" viewBox="0 0 1440 56" preserveAspectRatio="none" aria-hidden="true"><path d="M0 28C240 64 360 0 650 22S1120 64 1440 12V56H0Z" fill="currentColor" /></svg>
        </section>
      )}

      <main id="top" className="page">
        {error && <div className="message message-error" role="alert">{error}</div>}
        {notice && <div className="message message-success" role="status">{notice}</div>}

        {activeTab === "dispatch" && (
          <div className="main-column" key="dispatch">
            <section className="page-heading">
              <div>
                <span className="eyebrow">RÉPARTIR</span>
                <h1>Patientes en attente</h1>
                <p>Ajoutez les patientes non attribuées avec leur date prévue d’accouchement. Elles sont enregistrées automatiquement sur cet appareil.</p>
              </div>
              <span className="count-pill" aria-label={`${unassignedPatients.length} patientes en attente`}>{unassignedPatients.length}</span>
            </section>

            {teams.length === 0 && patients.length === 0 && (
              <div className="calendar-demo">
                <span>Vous pouvez aussi découvrir l’outil avec des données fictives.</span>
                <button className="button button-quiet" type="button" onClick={() => runStorageAction(loadDemo)}>Charger l’exemple</button>
              </div>
            )}

            <section className="panel">
              <div className="bulk-date-bar">
                <label className="field-label bulk-date-field">Date prévue groupée
                  <input type="date" value={groupDate} onChange={(event) => setGroupDate(event.target.value)} />
                </label>
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={!isValidIsoDate(groupDate) || unassignedPatients.length === 0}
                  onClick={() => runStorageAction(applyGroupDate)}
                >
                  {selectedUnassignedCount > 0
                    ? `Appliquer aux ${selectedUnassignedCount} sélectionnée${selectedUnassignedCount > 1 ? "s" : ""}`
                    : "Appliquer à toutes"}
                </button>
              </div>

              <div className="table-wrap">
                <table className="patient-table dispatch-patient-table" role="table" aria-label="Patientes en attente de répartition">
                  <thead>
                    <tr>
                      <th scope="col" className="checkbox-cell">
                        <input
                          type="checkbox"
                          aria-label="Tout sélectionner"
                          checked={unassignedPatients.length > 0 && selectedUnassignedCount === unassignedPatients.length}
                          disabled={unassignedPatients.length === 0}
                          onChange={(event) => toggleAllUnassignedPatients(event.target.checked)}
                        />
                      </th>
                      <th scope="col">Nom</th>
                      <th scope="col">Date prévue</th>
                      <th scope="col">Parité</th>
                      <th scope="col">PEC 100 %</th>
                      <th scope="col">Adresse</th>
                      <th scope="col"><span className="sr-only">Actions</span></th>
                    </tr>
                  </thead>
                  <tbody role="rowgroup">
                    {unassignedPatients.map((patient) => (
                      <tr role="row" key={patient.id}>
                        <td role="cell" className="checkbox-cell" data-label="Sélection">
                          <input
                            type="checkbox"
                            aria-label={`Sélectionner ${label(patient.name)}`}
                            checked={selectedPatientIds.has(patient.id)}
                            onChange={(event) => togglePatientSelection(patient.id, event.target.checked)}
                          />
                        </td>
                        <td role="cell" className="name-cell" data-label="Nom">
                          <label className="sr-only" htmlFor={`dispatch-patient-name-${patient.id}`}>Nom de la patiente</label>
                          <input
                            id={`dispatch-patient-name-${patient.id}`}
                            placeholder="Nouvelle patiente"
                            value={patient.name}
                            onChange={(event) => updatePatient(patient.id, { name: event.target.value })}
                          />
                        </td>
                        <td role="cell" className="date-cell" data-label="Date prévue">
                          <label className="sr-only" htmlFor={`dispatch-patient-date-${patient.id}`}>Date prévue</label>
                          <input
                            id={`dispatch-patient-date-${patient.id}`}
                            type="date"
                            value={patient.expectedDeliveryDate}
                            onChange={(event) => updatePatient(patient.id, { expectedDeliveryDate: event.target.value })}
                          />
                        </td>
                        <td role="cell" className="parity-cell" data-label="Parité">
                          <label className="sr-only" htmlFor={`dispatch-patient-parity-${patient.id}`}>Parité</label>
                          <select
                            id={`dispatch-patient-parity-${patient.id}`}
                            value={patient.parity}
                            onChange={(event) => updatePatient(patient.id, { parity: event.target.value as Patient["parity"] })}
                          >
                            <option value="">Choisir…</option>
                            <option value="primiparous">Primipare</option>
                            <option value="multiparous">Multipare</option>
                          </select>
                        </td>
                        <td role="cell" className="pec-cell" data-label="PEC 100 %">
                          <input
                            type="checkbox"
                            aria-label={`Éligible PEC 100 % : ${label(patient.name)}`}
                            checked={Boolean(patient.eligiblePec100)}
                            onChange={(event) => updatePatient(patient.id, { eligiblePec100: event.target.checked })}
                          />
                        </td>
                        <td role="cell" data-label="Adresse" className="location-cell">
                          <LocationEditor
                            idPrefix={`dispatch-patient-location-${patient.id}`}
                            value={patient}
                            onChange={(patch) => updatePatient(patient.id, patch)}
                          />
                        </td>
                        <td role="cell">
                          <button
                            type="button"
                            className="icon-button"
                            aria-label={`Retirer ${label(patient.name)}`}
                            title="Retirer la patiente"
                            onClick={() => runStorageAction(() => removePatient(patient))}
                          >
                            ×
                          </button>
                        </td>
                      </tr>
                    ))}
                    {unassignedPatients.length === 0 && (
                      <tr role="row">
                        <td role="cell" className="empty-cell" colSpan={7}>Aucune patiente en attente pour le moment.</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <div className="patient-list-footer">
                <button type="button" className="button button-secondary" onClick={() => runStorageAction(addUnassignedPatient)}>＋ Ajouter une patiente</button>
              </div>
            </section>

            {dispatchMonths.length > 0 && (
              <details className="panel cohort-teams-panel">
                <summary className="patient-list-summary">
                  <span><span className="eyebrow">AJUSTEMENTS DE SESSION</span><strong>Équipes et capacités par mois</strong></span>
                  <span className="muted">{dispatchMonths.length} mois concerné{dispatchMonths.length > 1 ? "s" : ""}</span>
                </summary>
                <p className="section-hint">Ces réglages s’appliquent uniquement à cette session de répartition et ne modifient pas Configuration.</p>
                {teams.length === 0 ? <p className="empty-team">Ajoutez d’abord des équipes dans Configuration.</p> : (
                  <div className="month-override-groups">
                    {dispatchMonths.map((month) => {
                      const monthPatientCount = unassignedPatients.filter(
                        (patient) => isValidIsoDate(patient.expectedDeliveryDate) && deliveryMonth(patient.expectedDeliveryDate) === month,
                      ).length;
                      return (
                        <div className="month-override-group" key={month}>
                          <div className="month-override-heading">
                            <strong>{monthLabel(month)}</strong>
                            <span className="muted">{monthPatientCount} {monthPatientCount === 1 ? "patiente à répartir" : "patientes à répartir"}</span>
                          </div>
                          <div className="cohort-team-settings">
                            {teams.map((team) => {
                              const override = monthOverrides[month]?.[team.id];
                              const enabled = override?.enabled !== false;
                              const disabledMembers = new Set(override?.disabledMemberIds ?? []);
                              const activeMemberCount = team.members.filter((member) => !disabledMembers.has(member.id)).length;
                              const existingCount = existingLoads.monthly.get(team.id)?.[month] ?? 0;
                              return (
                                <article className={`cohort-team-setting ${enabled ? "" : "is-disabled"}`} key={team.id}>
                                  <div className="cohort-team-setting-heading">
                                    <label>
                                      <input
                                        type="checkbox"
                                        checked={enabled}
                                        disabled={!enabled && activeMemberCount === 0}
                                        onChange={(event) => updateMonthTeamOverride(month, team.id, { enabled: event.target.checked })}
                                      />
                                      <strong>{label(team.name)}</strong>
                                    </label>
                                    <span>Déjà suivies : {existingCount} · {activeMemberCount}/{team.members.length} SF</span>
                                  </div>
                                  <div className="capacity-fields">
                                    <div className="cohort-capacity-heading">
                                      <strong>Capacité mensuelle</strong>
                                      <button
                                        type="button"
                                        className="text-button"
                                        disabled={!override || (!Object.prototype.hasOwnProperty.call(override, "minPatients") && !Object.prototype.hasOwnProperty.call(override, "maxPatients"))}
                                        onClick={() => resetMonthCapacity(month, team.id)}
                                      >
                                        Valeurs par défaut
                                      </button>
                                    </div>
                                    <label className="field-label">Minimum
                                      <input
                                        type="number"
                                        min="0"
                                        step="1"
                                        value={effectiveCapacity(override, team, "minPatients") ?? ""}
                                        onChange={(event) => updateMonthTeamOverride(month, team.id, { minPatients: numericInput(event.target.value) })}
                                      />
                                    </label>
                                    <label className="field-label">Maximum
                                      <input
                                        type="number"
                                        min="0"
                                        step="1"
                                        value={effectiveCapacity(override, team, "maxPatients") ?? ""}
                                        onChange={(event) => updateMonthTeamOverride(month, team.id, { maxPatients: numericInput(event.target.value) })}
                                      />
                                    </label>
                                  </div>
                                  <div className="cohort-member-toggles">
                                    {team.members.map((member) => (
                                      <label key={member.id}>
                                        <input
                                          type="checkbox"
                                          checked={!disabledMembers.has(member.id)}
                                          disabled={enabled && activeMemberCount === 1 && !disabledMembers.has(member.id)}
                                          onChange={(event) => toggleMonthMember(month, team, member.id, event.target.checked)}
                                        />
                                        {label(member.name)}
                                      </label>
                                    ))}
                                  </div>
                                </article>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </details>
            )}

            {proposal && (
              <section className="panel results-panel" aria-live="polite">
                <div className="panel-heading panel-heading-wrap">
                  <div><span className="eyebrow">RÉSULTAT</span><h2>Proposition de répartition</h2></div>
                  <span className={`status-pill status-${proposal.result.resultStatus}`}>{statusLabel(proposal.result.resultStatus)}</span>
                </div>
                {staleProposal && <div className="message message-warning">Les informations ont changé depuis cette proposition. Préparez-en une nouvelle avant de valider.</div>}
                <p className="section-hint">{statusMessage(proposal.result.resultStatus)} Les temps de trajet sont indicatifs.</p>
                <div className="team-results">
                  {proposal.result.teams.map((team) => {
                    const assignments = proposal.result.assignments.filter((assignment) => assignment.teamId === team.teamId);
                    const disabledMonths = new Set(proposal.disabledMonthsByTeamToken[team.teamId] ?? []);
                    return (
                      <section className="team-result" key={team.teamId}>
                        <div className="team-result-heading">
                          <h3>{proposal.teamNames[team.teamId] ?? "Équipe"}</h3>
                          <span>+{assignments.length} {assignments.length === 1 ? "nouvelle patiente" : "nouvelles patientes"}</span>
                        </div>
                        <div className="load-badges">
                          {(team.monthlyLoads ?? []).map((entry) => (
                            <span className={`load-badge ${disabledMonths.has(entry.month) ? "is-muted" : ""}`} key={entry.month}>
                              {monthLabel(entry.month)} : {disabledMonths.has(entry.month)
                                ? "désactivée"
                                : `${entry.existingCount} → ${entry.existingCount + entry.assignedCount} / ${entry.maxPatients}`}
                            </span>
                          ))}
                          {(team.yearlyLoads ?? []).map((entry) => (
                            <span className="load-badge load-badge-year" key={entry.year}>
                              Année {entry.year} : {entry.existingCount} → {entry.existingCount + entry.assignedCount}
                              {entry.pec100Count > 0 ? ` · PEC 100 % : ${entry.pec100Count}` : ""}
                            </span>
                          ))}
                        </div>
                        {assignments.length === 0 ? <p className="empty-team">Aucune nouvelle patiente assignée.</p> : (
                          <div className="assigned-patients">
                            {assignments.map((assignment) => {
                              const explanation = proposal.result.assignmentExplanations.find((item) => item.patientId === assignment.patientId && item.teamId === assignment.teamId);
                              const travelCost = proposal.result.candidateTravelCosts.find((item) => item.patientId === assignment.patientId && item.teamId === assignment.teamId);
                              const birthCentreTravel = proposal.result.birthCentreTravelTimes?.find((item) => item.patientId === assignment.patientId);
                              const travelByMember = new Map((travelCost?.memberSeconds ?? []).map((item) => [item.memberId, item]));
                              const memberIds = travelCost
                                ? travelCost.memberSeconds.map((item) => item.memberId)
                                : (proposal.teamMemberIds[assignment.teamId] ?? []);
                              const scoreDescription = explanation
                                ? `Score de correspondance : ${matchPercent(explanation.matchScore)}. Capacités ${matchPercent(explanation.criteriaScores.capacity)}, trajet ${matchPercent(explanation.criteriaScores.geography)}, parité ${matchPercent(explanation.criteriaScores.parity)}.`
                                : "Score de correspondance indisponible.";
                              const targetPreview = proposal.result.candidateTravelCosts.find((item) => item.patientId === assignment.patientId && item.teamId === moveTargetTeamId);
                              const targetAllowed = Boolean(moveTargetTeamId && canMoveDispatchPatient(proposal, assignment.patientId, moveTargetTeamId));
                              const patientDate = proposal.patientDates[assignment.patientId] ?? "";
                              return (
                                <div className="assigned-patient" key={assignment.patientId}>
                                  <div className="patient-result-row">
                                    <details>
                                      <summary>
                                        <span>{proposal.patientNames[assignment.patientId] ?? "Patiente"}</span>
                                        <span className="muted">· {formatDate(patientDate)}</span>
                                      </summary>
                                      <dl className="patient-result-details">
                                        <div><dt>Date prévue</dt><dd>{formatDate(patientDate)}</dd></div>
                                        <div><dt>Parité</dt><dd>{parityLabel(proposal.patientParities[assignment.patientId])}</dd></div>
                                        <div><dt>Éligible PEC 100 %</dt><dd>{proposal.patientPEC100[assignment.patientId] ? "Oui" : "Non"}</dd></div>
                                        <div><dt>Temps moyen de trajet</dt><dd>{explanation ? minutes(explanation.meanTravelSeconds) : "—"}</dd></div>
                                        {birthCentreTravel && (
                                          <div>
                                            <dt>Maison de naissance → domicile</dt>
                                            <dd>
                                              {birthCentreTravel.seconds === null
                                                ? "Non disponible"
                                                : <>{minutes(birthCentreTravel.seconds)}{birthCentreTravel.travelMode ? ` · ${travelModeLabel(birthCentreTravel.travelMode)}` : ""}</>}
                                            </dd>
                                          </div>
                                        )}
                                        <div className="patient-travel-detail">
                                          <dt>Temps de trajet par sage-femme</dt>
                                          <dd>{memberIds.length === 0 ? "Aucun temps de trajet disponible" : (
                                            <ul className="patient-travel-list">
                                              {memberIds.map((memberId) => {
                                                const travel = travelByMember.get(memberId);
                                                return (
                                                  <li key={memberId}>
                                                    <span className="patient-travel-member-name">{proposal.memberNames[memberId] ?? "Sage-femme"}</span>
                                                    <span className="patient-travel-meta">
                                                      {explanation?.closestMemberId === memberId && <span className="closest-member-badge">La plus proche</span>}
                                                      {travel?.travelMode && <span className="travel-mode-badge">{travelModeLabel(travel.travelMode)}</span>}
                                                      <strong>{travel ? minutes(travel.seconds) : "Non disponible"}</strong>
                                                    </span>
                                                  </li>
                                                );
                                              })}
                                            </ul>
                                          )}</dd>
                                        </div>
                                        <div className="patient-team-score-detail">
                                          <dt>Comparaison avec les autres équipes</dt>
                                          <dd>
                                            <details className="score-comparison">
                                              <summary>Afficher les scores par équipe</summary>
                                              <div className="table-wrap">
                                                <table className="score-comparison-table">
                                                  <thead><tr><th>Équipe</th><th>Score</th><th>Capacité</th><th>Trajet</th><th>Parité</th><th>Temps moyen</th></tr></thead>
                                                  <tbody>
                                                    {proposal.result.assignmentExplanations.filter((item) => item.patientId === assignment.patientId).map((item) => (
                                                      <tr key={item.teamId} className={item.teamId === assignment.teamId ? "is-current-team" : ""}>
                                                        <th scope="row">{proposal.teamNames[item.teamId] ?? "Équipe"}</th>
                                                        <td>{matchPercent(item.matchScore)}</td>
                                                        <td>{matchPercent(item.criteriaScores.capacity)}</td>
                                                        <td>{matchPercent(item.criteriaScores.geography)}</td>
                                                        <td>{matchPercent(item.criteriaScores.parity)}</td>
                                                        <td>{minutes(item.meanTravelSeconds)}</td>
                                                      </tr>
                                                    ))}
                                                  </tbody>
                                                </table>
                                              </div>
                                            </details>
                                          </dd>
                                        </div>
                                      </dl>
                                    </details>
                                    {explanation && (
                                      <button
                                        type="button"
                                        className="score-info"
                                        aria-label={`Score de correspondance : ${proposal.patientNames[assignment.patientId] ?? "Patiente"}`}
                                        aria-expanded={scorePatientId === assignment.patientId}
                                        aria-controls={`dispatch-score-${assignment.patientId}`}
                                        onClick={() => setScorePatientId((current) => current === assignment.patientId ? "" : assignment.patientId)}
                                      >
                                        i
                                      </button>
                                    )}
                                    {proposal.result.teams.length > 1 && (
                                      <button
                                        type="button"
                                        className="button button-small move-patient-button"
                                        disabled={staleProposal}
                                        onClick={() => {
                                          setMovePatientId((current) => current === assignment.patientId ? "" : assignment.patientId);
                                          setMoveTargetTeamId("");
                                        }}
                                      >
                                        Changer d’équipe
                                      </button>
                                    )}
                                  </div>
                                  {explanation && (
                                    <p id={`dispatch-score-${assignment.patientId}`} className="score-description" hidden={scorePatientId !== assignment.patientId}>
                                      {scoreDescription}
                                    </p>
                                  )}
                                  {movePatientId === assignment.patientId && (
                                    <div className="move-patient-editor">
                                      <label className="field-label">Équipe de destination
                                        <select className="select-control" value={moveTargetTeamId} onChange={(event) => setMoveTargetTeamId(event.target.value)}>
                                          <option value="">Choisir une équipe…</option>
                                          {proposal.result.teams.filter((item) => item.teamId !== assignment.teamId).map((item) => {
                                            const allowed = canMoveDispatchPatient(proposal, assignment.patientId, item.teamId);
                                            return (
                                              <option key={item.teamId} value={item.teamId} disabled={!allowed}>
                                                {proposal.teamNames[item.teamId] ?? "Équipe"}{allowed ? "" : " — capacité, activation ou PEC incompatible"}
                                              </option>
                                            );
                                          })}
                                        </select>
                                      </label>
                                      {moveTargetTeamId && (
                                        <div className="move-patient-preview">
                                          {!targetAllowed ? <p>Le déplacement ne respecterait pas les capacités mensuelles, l’activation de l’équipe ou l’équilibre PEC 100 %.</p> : targetPreview ? (
                                            <>
                                              <p><strong>Temps moyen estimé : {minutes(targetPreview.meanSeconds)}</strong></p>
                                              <ul>
                                                {targetPreview.memberSeconds.map((member) => (
                                                  <li key={member.memberId}>
                                                    {proposal.memberNames[member.memberId] ?? "Sage-femme"} : {minutes(member.seconds)}{member.travelMode ? ` · ${travelModeLabel(member.travelMode)}` : ""}
                                                  </li>
                                                ))}
                                              </ul>
                                            </>
                                          ) : <p>Les temps de trajet pour cette équipe ne sont pas disponibles.</p>}
                                        </div>
                                      )}
                                      <div className="move-patient-actions">
                                        <button type="button" className="text-button" onClick={() => { setMovePatientId(""); setMoveTargetTeamId(""); }}>Annuler</button>
                                        <button
                                          type="button"
                                          className="button button-primary"
                                          disabled={staleProposal || !moveTargetTeamId || !targetAllowed || !targetPreview}
                                          onClick={() => confirmDispatchMove(assignment.patientId, moveTargetTeamId)}
                                        >
                                          Confirmer le déplacement
                                        </button>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </section>
                    );
                  })}
                </div>
                <div className="cohort-actions">
                  <p>La validation enregistre les équipes choisies sur cet appareil. Les temps de trajet Google restent en mémoire uniquement.</p>
                  <button
                    type="button"
                    className="button button-primary"
                    disabled={
                      staleProposal
                      || running
                      || proposal.result.assignments.length === 0
                      || proposal.result.resultStatus === "infeasible"
                      || proposal.result.resultStatus === "needs_review"
                    }
                    onClick={() => runStorageAction(validateDispatch)}
                  >
                    Valider la répartition
                  </button>
                </div>
              </section>
            )}

            {!googleKeyConfigured && <p className="inline-notice">Ajoutez une clé Google Maps dans Configuration pour préparer une proposition.</p>}
            {calculationError && <div className="message message-error" role="alert">{calculationError}</div>}
            <div className="run-bar">
              <div>
                <strong>{proposal ? "Les données ont changé ?" : "Vérifiez la liste avant le calcul"}</strong>
                <span>{proposal ? "Modifiez les patientes ou les réglages de session puis préparez une nouvelle proposition." : "La proposition tient compte des charges mensuelles et annuelles déjà enregistrées."}</span>
              </div>
              <button
                type="button"
                className="button button-primary run-button"
                disabled={running || !googleKeyConfigured || unassignedPatients.length === 0}
                onClick={() => void calculateDispatch()}
              >
                {running ? "Calcul en cours…" : proposal ? "Préparer une nouvelle proposition" : "Préparer une proposition"}
                <span aria-hidden="true">→</span>
              </button>
            </div>
          </div>
        )}

        {activeTab === "calendar" && (
          <section className="panel calendar-panel" key={`calendar-${calendarYear}`}>
            {!selectedMonth ? (
              <>
                <div className="panel-heading panel-heading-wrap">
                  <div>
                    <span className="eyebrow">CALENDRIER</span>
                    <h1>Calendrier{selectedCalendarTeam ? ` · ${label(selectedCalendarTeam.name)}` : ""}</h1>
                  </div>
                  <div className="calendar-year">
                    <button type="button" className="icon-button" aria-label="Année précédente" onClick={() => { setCalendarYear((year) => year - 1); setSelectedMonth(""); }}>‹</button>
                    <strong>{calendarYear}</strong>
                    <button type="button" className="icon-button" aria-label="Année suivante" onClick={() => { setCalendarYear((year) => year + 1); setSelectedMonth(""); }}>›</button>
                  </div>
                </div>
                <p className="section-hint">Consultez la charge globale ou par équipe, puis ouvrez un mois pour voir, ajouter ou réattribuer les patientes.</p>

                {teams.length > 0 && (
                  <div className="team-filter-bar" role="group" aria-label="Filtrer le calendrier par équipe">
                    <button
                      type="button"
                      className={`team-filter-pill ${!selectedCalendarTeam ? "is-active" : ""}`}
                      aria-pressed={!selectedCalendarTeam}
                      onClick={() => setCalendarTeamId("")}
                    >
                      Toutes les équipes
                    </button>
                    {teams.map((team) => (
                      <button
                        type="button"
                        key={team.id}
                        className={`team-filter-pill ${selectedCalendarTeam?.id === team.id ? "is-active" : ""}`}
                        aria-pressed={selectedCalendarTeam?.id === team.id}
                        onClick={() => setCalendarTeamId(team.id)}
                      >
                        {label(team.name)}
                      </button>
                    ))}
                  </div>
                )}

                <div className="month-grid">
                  {MONTHS.map((month, index) => {
                    const monthValue = `${calendarYear}-${String(index + 1).padStart(2, "0")}`;
                    let assignedCount = 0;
                    if (selectedCalendarTeam) {
                      assignedCount = existingLoads.monthly.get(selectedCalendarTeam.id)?.[monthValue] ?? 0;
                    } else {
                      for (const teamMonthly of existingLoads.monthly.values()) assignedCount += teamMonthly[monthValue] ?? 0;
                    }
                    const allTeamsHaveCaps = teams.length > 0 && teams.every((team) => team.maxPatients !== null);
                    const monthCap = selectedCalendarTeam
                      ? selectedCalendarTeam.maxPatients
                      : (allTeamsHaveCaps ? teams.reduce((sum, team) => sum + (team.maxPatients ?? 0), 0) : null);
                    const overCap = monthCap !== null && assignedCount > monthCap;
                    return (
                      <button
                        type="button"
                        id={`month-${monthValue}`}
                        className={`month-card ${assignedCount > 0 ? "has-cohort" : ""} ${overCap ? "is-over-capacity" : ""}`}
                        key={monthValue}
                        onClick={() => {
                          setError(null);
                          setSelectedMonth(monthValue);
                          lastMonth.current = monthValue;
                        }}
                      >
                        <strong>{month}</strong>
                        <span>
                          {selectedCalendarTeam && monthCap !== null
                            ? `${assignedCount} / ${monthCap} ${assignedCount <= 1 ? "patiente" : "patientes"}`
                            : assignedCount > 0
                              ? `${assignedCount} ${assignedCount === 1 ? "patiente suivie" : "patientes suivies"}`
                              : "Aucune patiente suivie"}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </>
            ) : (
              <div className="month-detail main-column" key={selectedMonth}>
                <nav className="cohort-breadcrumb" aria-label="Fil d’Ariane">
                  <button type="button" className="breadcrumb-link" onClick={() => { lastMonth.current = selectedMonth; setSelectedMonth(""); }}>‹ Calendrier {calendarYear}</button>
                </nav>
                <section className="page-heading">
                  <div>
                    <span className="eyebrow">CALENDRIER · {calendarYear}{selectedCalendarTeam ? ` · ${label(selectedCalendarTeam.name).toUpperCase()}` : ""}</span>
                    <h1 ref={monthHeading} tabIndex={-1}>{monthLabel(selectedMonth)}</h1>
                    <p>Modifiez les fiches ou changez l’équipe d’une patiente. Choisir « Non assignée » la renvoie dans Répartir.</p>
                  </div>
                  <span className="count-pill" aria-label={`${calendarMonthPatients.length} patientes ce mois-ci`}>{calendarMonthPatients.length}</span>
                </section>

                {teams.length > 0 && (
                  <div className="team-filter-bar" role="group" aria-label="Filtrer ce mois par équipe">
                    <button
                      type="button"
                      className={`team-filter-pill ${!selectedCalendarTeam ? "is-active" : ""}`}
                      aria-pressed={!selectedCalendarTeam}
                      onClick={() => setCalendarTeamId("")}
                    >
                      Toutes les équipes
                    </button>
                    {teams.map((team) => (
                      <button
                        type="button"
                        key={team.id}
                        className={`team-filter-pill ${selectedCalendarTeam?.id === team.id ? "is-active" : ""}`}
                        aria-pressed={selectedCalendarTeam?.id === team.id}
                        onClick={() => setCalendarTeamId(team.id)}
                      >
                        {label(team.name)}
                      </button>
                    ))}
                  </div>
                )}

                {teams.length > 0 && (
                  <div className="calendar-summary" aria-label={`Charge de ${monthLabel(selectedMonth)}`}>
                    <div className="calendar-summary-grid">
                      {(selectedCalendarTeam ? [selectedCalendarTeam] : teams).map((team) => {
                        const monthAssigned = existingLoads.monthly.get(team.id)?.[selectedMonth] ?? 0;
                        const yearAssigned = existingLoads.yearly.get(team.id)?.[String(calendarYear)]?.assignedCount ?? 0;
                        return (
                          <article className="calendar-summary-card" key={team.id}>
                            <div className="calendar-summary-top">
                              <strong>{label(team.name)}</strong>
                              <span className="count-pill">{monthAssigned} / {team.maxPatients ?? "—"}</span>
                            </div>
                            <span className="muted">
                              Objectif min : {team.minPatients ?? "—"} · Année {calendarYear} : {yearAssigned}
                            </span>
                          </article>
                        );
                      })}
                    </div>
                  </div>
                )}

                <section className="panel">
                  <div className="table-wrap">
                    <table className="patient-table calendar-patient-table" role="table" aria-label={`Patientes de ${monthLabel(selectedMonth)}`}>
                      <thead>
                        <tr>
                          <th scope="col">Nom</th>
                          <th scope="col">Date prévue</th>
                          <th scope="col">Parité</th>
                          <th scope="col">PEC 100 %</th>
                          <th scope="col">Équipe</th>
                          <th scope="col">Adresse</th>
                          <th scope="col"><span className="sr-only">Actions</span></th>
                        </tr>
                      </thead>
                      <tbody role="rowgroup">
                        {calendarMonthPatients.map((patient) => (
                          <tr role="row" key={patient.id}>
                            <td role="cell" className="name-cell" data-label="Nom">
                              <label className="sr-only" htmlFor={`calendar-patient-name-${patient.id}`}>Nom de la patiente</label>
                              <input
                                id={`calendar-patient-name-${patient.id}`}
                                placeholder="Nouvelle patiente"
                                value={patient.name}
                                onChange={(event) => updatePatient(patient.id, { name: event.target.value })}
                              />
                            </td>
                            <td role="cell" className="date-cell" data-label="Date prévue">
                              <label className="sr-only" htmlFor={`calendar-patient-date-${patient.id}`}>Date prévue</label>
                              <input
                                id={`calendar-patient-date-${patient.id}`}
                                type="date"
                                value={patient.expectedDeliveryDate}
                                onChange={(event) => updatePatient(patient.id, { expectedDeliveryDate: event.target.value })}
                              />
                            </td>
                            <td role="cell" className="parity-cell" data-label="Parité">
                              <label className="sr-only" htmlFor={`calendar-patient-parity-${patient.id}`}>Parité</label>
                              <select
                                id={`calendar-patient-parity-${patient.id}`}
                                value={patient.parity}
                                onChange={(event) => updatePatient(patient.id, { parity: event.target.value as Patient["parity"] })}
                              >
                                <option value="">Choisir…</option>
                                <option value="primiparous">Primipare</option>
                                <option value="multiparous">Multipare</option>
                              </select>
                            </td>
                            <td role="cell" className="pec-cell" data-label="PEC 100 %">
                              <input
                                type="checkbox"
                                aria-label={`Éligible PEC 100 % : ${label(patient.name)}`}
                                checked={Boolean(patient.eligiblePec100)}
                                onChange={(event) => updatePatient(patient.id, { eligiblePec100: event.target.checked })}
                              />
                            </td>
                            <td role="cell" className="team-cell" data-label="Équipe">
                              <label className="sr-only" htmlFor={`calendar-patient-team-${patient.id}`}>Équipe</label>
                              <select
                                id={`calendar-patient-team-${patient.id}`}
                                value={patient.assignedTeamId ?? ""}
                                onChange={(event) => updatePatient(patient.id, { assignedTeamId: event.target.value || null })}
                              >
                                <option value="">Non assignée</option>
                                {teams.map((team) => (
                                  <option key={team.id} value={team.id}>{label(team.name)}</option>
                                ))}
                              </select>
                            </td>
                            <td role="cell" data-label="Adresse" className="location-cell">
                              <LocationEditor
                                idPrefix={`calendar-patient-location-${patient.id}`}
                                value={patient}
                                onChange={(patch) => updatePatient(patient.id, patch)}
                              />
                            </td>
                            <td role="cell">
                              <button
                                type="button"
                                className="icon-button"
                                aria-label={`Supprimer ${label(patient.name)}`}
                                title="Supprimer la patiente"
                                onClick={() => runStorageAction(() => removePatient(patient))}
                              >
                                ×
                              </button>
                            </td>
                          </tr>
                        ))}
                        {calendarMonthPatients.length === 0 && (
                          <tr role="row">
                            <td role="cell" className="empty-cell" colSpan={7}>Aucune patiente prévue pour ce mois.</td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                  <div className="patient-list-footer">
                    <button type="button" className="button button-secondary" onClick={() => runStorageAction(addCalendarPatient)}>＋ Ajouter une patiente ce mois-ci</button>
                  </div>
                </section>
              </div>
            )}
            {patients.length === 0 && teams.length === 0 && (
              <div className="calendar-demo">
                <span>Vous pouvez aussi découvrir l’outil avec des données fictives.</span>
                <button type="button" className="button button-quiet" onClick={() => runStorageAction(loadDemo)}>Charger l’exemple</button>
              </div>
            )}
          </section>
        )}

        {activeTab === "stats" && (
          <div className="main-column" key={`stats-${calendarYear}`}>
            <div className="panel-heading panel-heading-wrap">
              <div>
                <span className="eyebrow">STATISTIQUES</span>
                <h1>Statistiques{selectedStatsTeam && statsStatus !== "unassigned" ? ` · ${label(selectedStatsTeam.name)}` : ""}</h1>
              </div>
              <div className="calendar-year">
                <button type="button" className="icon-button" aria-label="Année précédente" onClick={() => setCalendarYear((year) => year - 1)}>‹</button>
                <strong>{calendarYear}</strong>
                <button type="button" className="icon-button" aria-label="Année suivante" onClick={() => setCalendarYear((year) => year + 1)}>›</button>
              </div>
            </div>

            <section className="panel stats-filters-panel" aria-label="Filtres statistiques">
              <div className="stats-presets" role="group" aria-label="Périodes rapides">
                {[
                  { label: "Toute l’année", start: 1, end: 12 },
                  { label: "T1 (Jan–Mar)", start: 1, end: 3 },
                  { label: "T2 (Avr–Juin)", start: 4, end: 6 },
                  { label: "T3 (Juil–Sep)", start: 7, end: 9 },
                  { label: "T4 (Oct–Déc)", start: 10, end: 12 },
                ].map((preset) => {
                  const active = periodStats.startMonth === preset.start && periodStats.endMonth === preset.end;
                  return (
                    <button
                      type="button"
                      key={preset.label}
                      className={`team-filter-pill ${active ? "is-active" : ""}`}
                      aria-pressed={active}
                      onClick={() => { setStatsStartMonth(preset.start); setStatsEndMonth(preset.end); }}
                    >
                      {preset.label}
                    </button>
                  );
                })}
                {hasCustomStatsFilters && (
                  <button
                    type="button"
                    className="text-button stats-reset-button"
                    onClick={() => {
                      setStatsStartMonth(1);
                      setStatsEndMonth(12);
                      setStatsTeamId("");
                      setStatsStatus("all");
                      setStatsParity("all");
                      setStatsPec("all");
                    }}
                  >
                    Réinitialiser les filtres
                  </button>
                )}
              </div>

              <div className="stats-filter-grid">
                <label className="field-label">Du mois
                  <select value={statsStartMonth} onChange={(event) => setStatsStartMonth(Number(event.target.value))}>
                    {MONTHS.map((month, index) => (
                      <option key={month} value={index + 1}>{month}</option>
                    ))}
                  </select>
                </label>
                <label className="field-label">Au mois
                  <select value={statsEndMonth} onChange={(event) => setStatsEndMonth(Number(event.target.value))}>
                    {MONTHS.map((month, index) => (
                      <option key={month} value={index + 1}>{month}</option>
                    ))}
                  </select>
                </label>
                <label className="field-label">Équipe
                  <select
                    value={statsStatus === "unassigned" ? "" : statsTeamId}
                    disabled={statsStatus === "unassigned"}
                    onChange={(event) => setStatsTeamId(event.target.value)}
                  >
                    <option value="">Toutes les équipes</option>
                    {teams.map((team) => (
                      <option key={team.id} value={team.id}>{label(team.name)}</option>
                    ))}
                  </select>
                </label>
                <label className="field-label">Statut
                  <select value={statsStatus} onChange={(event) => setStatsStatus(event.target.value as StatsStatusFilter)}>
                    <option value="all">Toutes (suivies + en attente)</option>
                    <option value="assigned">Suivies uniquement</option>
                    <option value="unassigned">En attente uniquement</option>
                  </select>
                </label>
                <label className="field-label">Parité
                  <select value={statsParity} onChange={(event) => setStatsParity(event.target.value as StatsParityFilter)}>
                    <option value="all">Toutes les parités</option>
                    <option value="primiparous">Primipares</option>
                    <option value="multiparous">Multipares</option>
                    <option value="unset">Non renseignée</option>
                  </select>
                </label>
                <label className="field-label">PEC 100 %
                  <select value={statsPec} onChange={(event) => setStatsPec(event.target.value as StatsPecFilter)}>
                    <option value="all">Toutes</option>
                    <option value="pec">Éligibles PEC 100 %</option>
                    <option value="non_pec">Non éligibles</option>
                  </select>
                </label>
              </div>
            </section>

            <section className="panel stats-panel" aria-label={`Statistiques ${calendarYear}`}>
              <div className="stats-kpi-grid">
                <article className="stats-kpi-card">
                  <span className="stats-kpi-label">Patientes (sélection)</span>
                  <strong>{periodStats.matchingCount}</strong>
                  <span className="muted">{periodStats.assignedCount} suivies · {periodStats.unassignedCount} en attente</span>
                </article>
                <article className="stats-kpi-card">
                  <span className="stats-kpi-label">Capacité sur la période</span>
                  <strong>{periodStats.periodCapacityMax !== null ? `${periodStats.assignedCount} / ${periodStats.periodCapacityMax}` : "—"}</strong>
                  <span className="muted">
                    {periodStats.periodCapacityMax !== null
                      ? `${percentLabel(periodStats.assignedCount, periodStats.periodCapacityMax)} sur ${periodStats.monthCount} mois`
                      : statsStatus === "unassigned"
                        ? "Non applicable aux patientes en attente"
                        : "Définissez un maximum par équipe"}
                  </span>
                </article>
                <article className="stats-kpi-card">
                  <span className="stats-kpi-label">Parité (Primi / Multi)</span>
                  <strong>{periodStats.primiparousCount} / {periodStats.multiparousCount}</strong>
                  <span className="muted">
                    {percentLabel(periodStats.primiparousCount, periodStats.matchingCount)} · {percentLabel(periodStats.multiparousCount, periodStats.matchingCount)}
                    {periodStats.unsetParityCount > 0 ? ` · ${periodStats.unsetParityCount} n.r.` : ""}
                  </span>
                </article>
                <article className="stats-kpi-card">
                  <span className="stats-kpi-label">PEC 100 %</span>
                  <strong>{periodStats.pec100Count}</strong>
                  <span className="muted">{percentLabel(periodStats.pec100Count, periodStats.matchingCount)} de la sélection</span>
                </article>
              </div>

              <div className="stats-block">
                <div className="stats-block-heading">
                  <h3>Répartition mensuelle</h3>
                  {periodStats.monthlyCapacityMax !== null && (
                    <span className="muted">Capacité max : {periodStats.monthlyCapacityMax} / mois</span>
                  )}
                </div>
                <div
                  className="stats-bars"
                  style={{ gridTemplateColumns: `repeat(${periodStats.monthlyBuckets.length}, minmax(0, 1fr))` }}
                  role="list"
                  aria-label={`Répartition mensuelle ${calendarYear}`}
                >
                  {(() => {
                    const scaleMax = Math.max(
                      periodStats.monthlyCapacityMax ?? 0,
                      ...periodStats.monthlyBuckets.map((bucket) => bucket.count),
                      1,
                    );
                    return periodStats.monthlyBuckets.map((bucket) => {
                      const heightPct = Math.round((bucket.count / scaleMax) * 100);
                      const overCap = periodStats.monthlyCapacityMax !== null && bucket.count > periodStats.monthlyCapacityMax;
                      return (
                        <button
                          type="button"
                          role="listitem"
                          key={bucket.monthValue}
                          className={`stats-bar-item ${overCap ? "is-over-capacity" : ""}`}
                          aria-label={`${MONTHS[bucket.monthIndex]} ${calendarYear} : ${bucket.count} ${bucket.count <= 1 ? "patiente" : "patientes"}`}
                          onClick={() => {
                            setError(null);
                            if (statsStatus !== "unassigned") setCalendarTeamId(selectedStatsTeam?.id ?? "");
                            setSelectedMonth(bucket.monthValue);
                            lastMonth.current = bucket.monthValue;
                            setActiveTab("calendar");
                          }}
                        >
                          <span className="stats-bar-count">{bucket.count}</span>
                          <span className="stats-bar-track" aria-hidden="true">
                            <span className="stats-bar-fill" style={{ height: `${heightPct}%` }} />
                          </span>
                          <span className="stats-bar-label">{SHORT_MONTHS[bucket.monthIndex]}</span>
                        </button>
                      );
                    });
                  })()}
                </div>
              </div>

              {periodStats.teams.length > 0 && statsStatus !== "unassigned" && (
                <div className="stats-block">
                  <div className="stats-block-heading">
                    <h3>Équilibre par équipe</h3>
                    <span className="muted">Cliquez sur une équipe pour filtrer les statistiques</span>
                  </div>
                  <div className="table-wrap">
                    <table className="score-comparison-table stats-team-table">
                      <thead>
                        <tr>
                          <th scope="col">Équipe</th>
                          <th scope="col">Suivies</th>
                          <th scope="col">Primipares</th>
                          <th scope="col">Multipares</th>
                          <th scope="col">PEC 100 %</th>
                          <th scope="col">Pic mensuel</th>
                        </tr>
                      </thead>
                      <tbody>
                        {periodStats.teams.map((entry) => {
                          const isSelected = selectedStatsTeam?.id === entry.teamId;
                          return (
                            <tr key={entry.teamId} className={isSelected ? "is-current-team" : ""}>
                              <th scope="row">
                                <button
                                  type="button"
                                  className="text-button stats-team-link"
                                  onClick={() => setStatsTeamId(isSelected ? "" : entry.teamId)}
                                >
                                  {label(entry.teamName)}
                                </button>
                              </th>
                              <td><strong>{entry.assignedCount}</strong></td>
                              <td>{entry.primiparousCount}</td>
                              <td>{entry.multiparousCount}</td>
                              <td>{entry.pec100Count}</td>
                              <td>{entry.peakMonthCount} / {entry.maxPatients ?? "—"}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </section>
          </div>
        )}

        {activeTab === "configuration" && (
          <div className="main-column" key="configuration">
            <nav className="cohort-breadcrumb" aria-label="Fil d’Ariane">
              <button className="breadcrumb-link" type="button" disabled={importing} onClick={() => setActiveTab("dispatch")}>‹ Retour à la répartition</button>
              <span aria-hidden="true">›</span>
              <span aria-current="page">Configuration</span>
            </nav>
            <section className="configuration-section" aria-label="Configuration générale">
            <div className="page-heading">
              <div><span className="eyebrow">CONFIGURATION GÉNÉRALE</span><h1 id="teams-heading">Équipes et capacités</h1><p>Les modifications sont enregistrées automatiquement. Ces valeurs s’appliquent par défaut à chaque mois. Vous pouvez les ajuster pour une session dans Répartir.</p></div>
              <button className="button button-secondary" disabled={importing} onClick={() => runStorageAction(addTeam)}>＋ Ajouter une équipe</button>
            </div>
            {teams.length === 0 && <div className="inline-notice">Ajoutez les équipes qui prendront en charge les patientes.</div>}
            <div className="team-grid" inert={importing}>
              {teams.map((team) => (
                  <article className="team-card" key={team.id}>
                    {teamSaveError?.teamId === team.id && <div className="message message-error" role="alert">{teamSaveError.message}</div>}
                    <div className="team-card-top">
                      <label className="field-label team-name-field">Nom de l’équipe<input value={team.name} onChange={(event) => saveTeam({ ...team, name: event.target.value })} /></label>
                      <button className="icon-button danger-text" aria-label={`Supprimer ${label(team.name)}`} title="Supprimer l’équipe" onClick={() => runStorageAction(() => deleteTeam(team))}>×</button>
                    </div>
                    <div className="capacity-fields">
                      <label className="field-label">Minimum de patientes<input type="number" min="0" step="1" value={team.minPatients ?? ""} onChange={(event) => updateCapacity(team.id, "minPatients", numericInput(event.target.value))} /></label>
                      <label className="field-label">Maximum de patientes<input type="number" min="0" step="1" value={team.maxPatients ?? ""} onChange={(event) => updateCapacity(team.id, "maxPatients", numericInput(event.target.value))} /></label>
                    </div>
                    <div className="members-heading"><strong>Sages-femmes et lieux</strong><span>{team.members.length}</span></div>
                    {team.members.map((member) => (
                      <div className="member-entry" key={member.id}>
                        <div className="member-entry-name">
                          <label className="sr-only" htmlFor={`member-name-${member.id}`}>Nom de la sage-femme</label>
                          <input id={`member-name-${member.id}`} placeholder="Nom de la sage-femme" value={member.name} onChange={(event) => updateMember(team, member.id, { name: event.target.value })} />
                          <button className="icon-button" aria-label={`Retirer ${label(member.name)}`} title="Retirer la sage-femme" disabled={team.members.length < 2} onClick={() => removeMember(team, member.id)}>×</button>
                        </div>
                        <LocationEditor idPrefix={`member-location-${member.id}`} value={member} compact onChange={(patch) => updateMember(team, member.id, patch)} />
                        <div className="member-entry-mode">
                          <label className="sr-only" htmlFor={`member-travel-mode-${member.id}`}>Mode de transport de {label(member.name)}</label>
                          <select
                            id={`member-travel-mode-${member.id}`}
                            value={member.travelMode ?? DEFAULT_TRAVEL_MODE}
                            onChange={(event) => updateMember(team, member.id, { travelMode: event.target.value as TravelMode })}
                          >
                            <option value="BICYCLE">Vélo</option>
                            <option value="TRANSIT">Transports en commun</option>
                            <option value="DRIVE">Voiture</option>
                          </select>
                        </div>
                      </div>
                    ))}
                    <button className="text-button add-member" onClick={() => addMember(team)}>＋ Ajouter une sage-femme</button>
                  </article>
              ))}
            </div>
            <section className="panel" aria-labelledby="birth-centre-heading">
              <div className="panel-heading"><h2 id="birth-centre-heading">Maison de naissance</h2></div>
              <p className="section-hint">Adresse facultative, enregistrée automatiquement sur cet appareil. Le trajet vers chaque patiente est calculé à vélo et en transports en commun ; le plus rapide est affiché à titre indicatif, sans effet sur la répartition. Laissez le champ vide pour ne pas calculer ces trajets.</p>
              {settingsSaveError && <div className="message message-error" role="alert">{settingsSaveError}</div>}
              <div inert={importing}>
                <LocationEditor idPrefix="birth-centre-location" addressLabel="Adresse de la maison de naissance" value={settings.birthCentre ?? {}} onChange={saveBirthCentre} />
              </div>
            </section>
            </section>
            <section className="configuration-section technical-settings" aria-labelledby="technical-settings-heading">
              <div className="panel-heading"><h2 id="technical-settings-heading">Configuration technique</h2></div>
            <section className="panel">
              <div className="panel-heading"><h3>Import et export des données</h3></div>
              <p className="section-hint">Exportez une sauvegarde JSON ou importez un fichier exporté par l’application. La clé Google Maps n’est pas incluse.</p>
              <div className="api-key-actions">
                <button className="button button-secondary" disabled={importing || running} onClick={() => runStorageAction(exportData)}>Exporter les données</button>
                <button className="button button-secondary" disabled={importing || running} onClick={() => importDialog.current?.showModal()}>Importer les données</button>
                {(patients.length > 0 || teams.length > 0) && <button className="button button-danger" disabled={importing || running} onClick={() => runStorageAction(clearAllData)}>Tout supprimer</button>}
              </div>
              <dialog ref={importDialog} className="import-dialog" aria-labelledby="import-heading" onClose={() => { setImportMode("merge"); importDialog.current?.querySelector("form")?.reset(); }}>
                <form onSubmit={(event) => {
                  event.preventDefault();
                  const file = new FormData(event.currentTarget).get("backup");
                  if (!(file instanceof File) || !file.name) return;
                  importDialog.current?.close();
                  void importData(file, importMode);
                }}>
                  <div className="panel-heading"><h3 id="import-heading">Importer les données</h3></div>
                  <label className="field-label">Fichier JSON
                    <input type="file" name="backup" accept=".json,application/json" required />
                  </label>
                  <label className="field-label">Mode d’import
                    <select value={importMode} onChange={(event) => setImportMode(event.target.value as "merge" | "replace")}>
                      <option value="merge">Fusionner avec les données existantes</option>
                      <option value="replace">Remplacer toutes les données</option>
                    </select>
                  </label>
                  <p className="section-hint">En mode fusion, les éléments existants de même identifiant sont conservés. Le remplacement supprime toutes les données actuelles avant l’import.</p>
                  <div className="api-key-actions">
                    <button className="button button-quiet" type="button" onClick={() => importDialog.current?.close()}>Annuler</button>
                    <button className="button button-primary" type="submit">Importer</button>
                  </div>
                </form>
              </dialog>
            </section>
            <GoogleApiKeySettings configured={googleKeyConfigured} onChange={setGoogleKeyConfigured} />
            </section>
          </div>
        )}
        <footer className="footer"><span>Maisons de naissance · Répartition des patientes</span></footer>
      </main>
    </div>
  );
}

interface LocationEditorProps {
  idPrefix: string;
  value: LocationFields;
  compact?: boolean;
  addressLabel?: string;
  onChange: (patch: Partial<LocationFields>) => void;
}

function LocationEditor({ idPrefix, value, compact = false, addressLabel, onChange }: LocationEditorProps) {
  const address = value.address ?? "";
  const placeId = value.placeId ?? "";
  const selectedAddress = value.selectedAddress ?? "";

  return (
    <div className={`location-editor ${compact ? "location-editor-compact" : ""}`}>
      <div className="location-entry">
        <label className={addressLabel ? "field-label" : "sr-only"} htmlFor={`${idPrefix}-address`}>{addressLabel ?? "Adresse"}</label>
        <input
          id={`${idPrefix}-address`}
          type="text"
          autoComplete="off"
          placeholder="Saisir une adresse"
          value={selectedAddress || address}
          onChange={(event) => {
            onChange({ address: event.target.value, placeId: "", selectedAddress: "" });
          }}
        />
        {placeId && selectedAddress && <span className="location-hint">Adresse Google enregistrée</span>}
      </div>
    </div>
  );
}
