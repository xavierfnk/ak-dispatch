export type Parity = "primiparous" | "multiparous";
export type TravelMode = "BICYCLE" | "TRANSIT" | "DRIVE";
export const DEFAULT_TRAVEL_MODE: TravelMode = "BICYCLE";

export interface LocationFields {
  address?: string;
  placeId?: string;
  selectedAddress?: string;
}

export interface Member extends LocationFields {
  id: string;
  name: string;
  travelMode?: TravelMode;
}

export interface Team {
  id: string;
  name: string;
  members: Member[];
  minPatients: number | null;
  maxPatients: number | null;
}

export interface Patient extends LocationFields {
  id: string;
  name: string;
  parity: Parity | "";
  eligiblePec100?: boolean;
  expectedDeliveryDate: string;
  assignedTeamId: string | null;
}

export interface AppSettings {
  id: "default";
  birthCentre?: LocationFields;
}

export interface TeamPeriodLoad {
  assignedCount: number;
  primiparousCount?: number;
  multiparousCount?: number;
  pec100Count?: number;
}

export interface MonthTeamOverride {
  enabled?: boolean;
  minPatients?: number;
  maxPatients?: number;
  disabledMemberIds?: string[];
}

export interface CalculateRequest {
  requestId: string;
  patients: Array<{
    id: string;
    expectedDeliveryDate: string;
    location: LocationInput;
    parity: Parity;
    eligiblePec100?: boolean;
    eligibleTeamIds?: string[];
  }>;
  teams: Array<{
    id: string;
    minPatients: number;
    maxPatients: number;
    members: Array<{
      id: string;
      location: LocationInput;
      travelMode?: TravelMode;
    }>;
    existingMonthlyLoads?: Record<string, number>;
    existingYearlyLoads?: Record<string, TeamPeriodLoad>;
    monthOverrides?: Record<string, MonthTeamOverride>;
  }>;
  settings: {
    weights: { capacity: number; geography: number; parity: number };
    referenceTravelTimeMinutes: number;
    birthCentre?: LocationInput;
  };
}

export type LocationInput =
  | { address: string }
  | { placeId: string };
