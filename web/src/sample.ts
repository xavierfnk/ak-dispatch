import type { AppSettings, Parity, Patient, Team } from "./types.ts";

const id = () => crypto.randomUUID();

type DemoPatientSeed = [
  date: string,
  address: string,
  parity: Parity,
  teamIndex: 0 | 1 | 2 | null,
  eligiblePec100?: boolean,
];

const DEMO_PATIENTS: DemoPatientSeed[] = [
  // Existing assigned load across Jan–Apr 2027 (varied monthly/yearly loads, parities, and PEC 100%)
  ["2027-01-05", "Place d'Italie, Paris", "primiparous", 0, true],
  ["2027-01-11", "Parc Montsouris, Paris", "multiparous", 0],
  ["2027-01-14", "Gare de Lyon, Paris", "primiparous", 1],
  ["2027-01-20", "Place de la Bastille, Paris", "multiparous", 1],
  ["2027-01-26", "Parc de la Villette, Paris", "multiparous", 2],

  ["2027-02-04", "Gare Montparnasse, Paris", "primiparous", 0],
  ["2027-02-09", "Jardin du Luxembourg, Paris", "multiparous", 0],
  ["2027-02-15", "Place de la Nation, Paris", "primiparous", 1, true],
  ["2027-02-19", "Porte de la Chapelle, Paris", "primiparous", 2],
  ["2027-02-24", "Gare du Nord, Paris", "multiparous", 2],

  ["2027-03-03", "Gare d'Austerlitz, Paris", "primiparous", 0, true],
  ["2027-03-10", "Place des Vosges, Paris", "multiparous", 1],
  ["2027-03-18", "Place de la République, Paris", "primiparous", 1],
  ["2027-03-25", "Place de Clichy, Paris", "multiparous", 2, true],

  ["2027-04-02", "Jardin des Plantes, Paris", "primiparous", 0],
  ["2027-04-06", "Place Denfert-Rochereau, Paris", "multiparous", 0],
  ["2027-04-12", "Bercy Village, Paris", "multiparous", 1],
  ["2027-04-17", "Parc des Buttes-Chaumont, Paris", "primiparous", 2],

  // Unassigned patients ready to dispatch across Apr–May 2027
  ["2027-04-08", "Place d'Italie, Paris", "primiparous", null, true],
  ["2027-04-14", "Place de la République, Paris", "multiparous", null],
  ["2027-04-21", "Gare d'Austerlitz, Paris", "primiparous", null],
  ["2027-04-27", "Parc de la Villette, Paris", "multiparous", null],
  ["2027-05-06", "Place de la Nation, Paris", "primiparous", null, true],
  ["2027-05-19", "Gare Montparnasse, Paris", "multiparous", null],
];

export function syntheticDemo(): { teams: Team[]; patients: Patient[]; settings: AppSettings } {
  const teams: Team[] = [
    {
      id: id(),
      name: "Équipe A",
      minPatients: 3,
      maxPatients: 5,
      members: [
        { id: id(), name: "Sage-femme A1", address: "Place d'Italie, Paris", placeId: "", travelMode: "BICYCLE" },
        { id: id(), name: "Sage-femme A2", address: "Gare Montparnasse, Paris", placeId: "", travelMode: "TRANSIT" },
      ],
    },
    {
      id: id(),
      name: "Équipe B",
      minPatients: 3,
      maxPatients: 5,
      members: [
        { id: id(), name: "Sage-femme B1", address: "Gare de Lyon, Paris", placeId: "", travelMode: "BICYCLE" },
        { id: id(), name: "Sage-femme B2", address: "Place de la Bastille, Paris", placeId: "", travelMode: "DRIVE" },
      ],
    },
    {
      id: id(),
      name: "Équipe C",
      minPatients: 3,
      maxPatients: 6,
      members: [
        { id: id(), name: "Sage-femme C1", address: "Porte de la Chapelle, Paris", placeId: "", travelMode: "TRANSIT" },
        { id: id(), name: "Sage-femme C2", address: "Parc de la Villette, Paris", placeId: "", travelMode: "DRIVE" },
      ],
    },
  ];
  const patients: Patient[] = DEMO_PATIENTS.map(([expectedDeliveryDate, address, parity, teamIndex, eligiblePec100], index) => ({
    id: id(),
    name: `Patiente ${String(index + 1).padStart(2, "0")}`,
    address,
    placeId: "",
    parity,
    ...(eligiblePec100 ? { eligiblePec100 } : {}),
    expectedDeliveryDate,
    assignedTeamId: teamIndex === null ? null : teams[teamIndex].id,
  }));
  const settings: AppSettings = { id: "default" };
  return { teams, patients, settings };
}
