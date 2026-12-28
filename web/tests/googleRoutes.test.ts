import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ProviderError } from "../src/dispatch/errors.ts";
import { googleRoutesProvider, parseDurationSeconds } from "../src/dispatch/googleRoutes.ts";
import { calculateWithProvider } from "../src/dispatch/calculate.ts";
import type { CalculateRequest } from "../src/types.ts";

type FetchHandler = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function mockFetch(handler: FetchHandler): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = handler as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function request(
  teams: CalculateRequest["teams"],
  patients: Array<Omit<CalculateRequest["patients"][number], "expectedDeliveryDate"> & { expectedDeliveryDate?: string }>,
): CalculateRequest {
  return {
    requestId: "request-token",
    patients: patients.map((patient) => ({ expectedDeliveryDate: "2027-04-10", ...patient })),
    teams,
    settings: { weights: { capacity: 0.8, geography: 0.15, parity: 0.05 }, referenceTravelTimeMinutes: 30 },
  };
}

test("each member is routed using their preferred travel mode (bike, transit, or car)", async () => {
  const callsByMode = new Map<string, string[]>();
  const restore = mockFetch(async (_input, init) => {
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers["X-Goog-Api-Key"], "test-key");
    assert.equal(headers["X-Goog-FieldMask"], "originIndex,destinationIndex,duration,status,condition");
    assert.equal(init?.redirect, "error");
    const body = JSON.parse(String(init?.body)) as {
      travelMode: string;
      origins: Array<{ waypoint: { address?: string } }>;
      destinations: Array<{ waypoint: { address?: string } }>;
    };
    callsByMode.set(body.travelMode, body.origins.map((origin) => origin.waypoint.address ?? ""));
    assert.equal(body.origins.length, 1);
    assert.equal(body.destinations.length, 1);
    const durationByMode: Record<string, string> = { BICYCLE: "60s", TRANSIT: "90s", DRIVE: "120s" };
    return new Response(JSON.stringify([
      { originIndex: 0, destinationIndex: 0, duration: durationByMode[body.travelMode], condition: "ROUTE_EXISTS", status: { code: 0 } },
    ]), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  try {
    const matrix = await googleRoutesProvider("test-key").compute(request(
      [{
        id: "team-private",
        minPatients: 0,
        maxPatients: 2,
        members: [
          { id: "member-a", location: { address: "40 Rue de Rivoli, Paris" }, travelMode: "BICYCLE" },
          { id: "member-b", location: { address: "27 Rue Saint-Denis, Paris" }, travelMode: "TRANSIT" },
          { id: "member-c", location: { address: "10 Avenue de la République, Paris" }, travelMode: "DRIVE" },
        ],
      }],
      [{ id: "patient-private", location: { address: "Place d'Italie, Paris" }, parity: "primiparous" }],
    ));
    assert.equal(matrix.elementCount, 3);
    assert.equal(matrix.costs[0][0], 90);
    assert.deepEqual(callsByMode.get("BICYCLE"), ["40 Rue de Rivoli, Paris"]);
    assert.deepEqual(callsByMode.get("TRANSIT"), ["27 Rue Saint-Denis, Paris"]);
    assert.deepEqual(callsByMode.get("DRIVE"), ["10 Avenue de la République, Paris"]);
    assert.deepEqual(matrix.candidateCosts[0].memberSeconds.map((member) => member.seconds), [60, 90, 120]);
    assert.deepEqual(matrix.candidateCosts[0].memberSeconds.map((member) => member.travelMode), ["BICYCLE", "TRANSIT", "DRIVE"]);
  } finally {
    restore();
  }
});

test("route requests contain only addresses and routing options", async () => {
  let calls = 0;
  const restore = mockFetch(async (_input, init) => {
    calls++;
    const payload = String(init?.body);
    for (const forbidden of ["team-private", "member-private", "patient-private", "primiparous", "eligiblePec100", "2027-04-10"]) {
      assert.ok(!payload.includes(forbidden), `Google request included local assignment data ${forbidden}: ${payload}`);
    }
    const body = JSON.parse(payload) as {
      origins: Array<{ waypoint: { address?: string } }>;
      destinations: Array<{ waypoint: { address?: string } }>;
    };
    assert.equal(body.origins[0].waypoint.address, "40 Rue de Rivoli, Paris");
    assert.equal(body.destinations[0].waypoint.address, "27 Rue Saint-Denis, Paris");
    return new Response(JSON.stringify([{ originIndex: 0, destinationIndex: 0, duration: "60s", condition: "ROUTE_EXISTS", status: { code: 0 } }]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });

  try {
    await googleRoutesProvider("test-key").compute(request(
      [{ id: "team-private", minPatients: 0, maxPatients: 1, members: [{ id: "member-private", location: { address: "40 Rue de Rivoli, Paris" } }] }],
      [{ id: "patient-private", location: { address: "27 Rue Saint-Denis, Paris" }, parity: "primiparous", eligiblePec100: true }],
    ));
    assert.equal(calls, 1);
  } finally {
    restore();
  }
});

test("an unresolved member route does not produce a partial mean", async () => {
  let calls = 0;
  const restore = mockFetch(async () => {
    calls++;
    return new Response(JSON.stringify([
      { originIndex: 0, destinationIndex: 0, duration: "60s", condition: "ROUTE_EXISTS", status: { code: 0 } },
      { originIndex: 1, destinationIndex: 0, condition: "ROUTE_NOT_FOUND", status: { code: 0 } },
    ]), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  try {
    const matrix = await googleRoutesProvider("test-key").compute(request(
      [{
        id: "team-token",
        minPatients: 0,
        maxPatients: 1,
        members: [
          { id: "member-a", location: { address: "Paris" } },
          { id: "member-b", location: { address: "Lyon" } },
        ],
      }],
      [{ id: "patient-token", location: { address: "Paris" }, parity: "primiparous" }],
    ));
    assert.equal(matrix.unresolvedRoutes.length, 1);
    assert.equal(matrix.unresolvedRoutes[0].memberId, "member-b");
    assert.equal(calls, 1);
    assert.equal(matrix.candidateCosts.length, 0);
  } finally {
    restore();
  }
});

test("matrix requests stay within Google waypoint and element limits", async () => {
  let calls = 0;
  const modes = new Set<string>();
  const restore = mockFetch(async (_input, init) => {
    calls++;
    const payload = String(init?.body);
    if (calls === 1) {
      assert.ok(payload.includes('"placeId":"origin-place-0"'));
      assert.ok(!payload.includes("member-"));
    }
    const body = JSON.parse(payload) as {
      travelMode: string;
      origins: unknown[];
      destinations: unknown[];
    };
    modes.add(body.travelMode);
    const maxElements = body.travelMode === "TRANSIT" ? 100 : 625;
    assert.ok(body.origins.length * body.destinations.length <= maxElements);
    assert.ok(body.origins.length + body.destinations.length <= 50);
    const elements = body.origins.flatMap((_origin, originIndex) =>
      body.destinations.map((_destination, destinationIndex) => ({
        originIndex,
        destinationIndex,
        duration: "60s",
        condition: "ROUTE_EXISTS",
        status: { code: 0 },
      })),
    );
    return new Response(JSON.stringify(elements), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  try {
    const modeOrder = ["BICYCLE", "TRANSIT", "DRIVE"] as const;
    const members = Array.from({ length: 26 }, (_, index) => ({
      id: `member-${index}`,
      location: { placeId: `origin-place-${index}` },
      travelMode: modeOrder[index < 10 ? 0 : index < 21 ? 1 : 2],
    }));
    const patients = Array.from({ length: 26 }, (_, index) => ({ id: `patient-${index}`, location: { placeId: `destination-place-${index}` }, parity: "primiparous" as const }));
    const input = request(
      [{ id: "team", minPatients: 0, maxPatients: 26, members }],
      patients,
    );
    input.settings.birthCentre = { placeId: "centre-place" };
    const matrix = await googleRoutesProvider("test-key").compute(input);
    // BICYCLE: 11x26 (1x2=2 calls), TRANSIT: 12x26 (2x3=6 calls), DRIVE: 5x26 (1x2=2 calls)
    assert.equal(calls, 10);
    assert.equal(matrix.elementCount, 26 * 26 + 2 * 26);
    assert.equal(matrix.candidateCosts.length, 26);
    assert.deepEqual(matrix.birthCentreTravelTimes, patients.map((patient) => ({ patientId: patient.id, seconds: 60, travelMode: "BICYCLE" })));
    assert.ok(modes.has("BICYCLE"));
    assert.ok(modes.has("TRANSIT"));
    assert.ok(modes.has("DRIVE"));
  } finally {
    restore();
  }
});

test("quota errors are safe and not retried", async () => {
  let calls = 0;
  const restore = mockFetch(async () => {
    calls++;
    return new Response('{"error":{"message":"private provider detail"}}', { status: 429 });
  });

  try {
    await assert.rejects(
      () => googleRoutesProvider("test-key").compute(request(
        [{ id: "team", minPatients: 0, maxPatients: 1, members: [{ id: "member", location: { address: "Paris" } }] }],
        [{ id: "patient", location: { address: "Paris" }, parity: "primiparous" }],
      )),
      (error: unknown) => error instanceof ProviderError && error.code === "provider_quota_exceeded" && !error.message.includes("private provider detail"),
    );
    assert.equal(calls, 1);
  } finally {
    restore();
  }
});

test("birth-centre routes are calculated once per patient without changing team costs", async () => {
  // given
  const input = request(
    [{ id: "team", minPatients: 0, maxPatients: 2, members: [{ id: "member", location: { address: "Member home" }, travelMode: "BICYCLE" }] }],
    [
      { id: "p1", location: { address: "Patient one" }, parity: "primiparous", eligiblePec100: false },
      { id: "p2", location: { address: "Patient two" }, parity: "multiparous", eligiblePec100: false },
    ],
  );
  input.settings.birthCentre = { address: "Birth centre" };
  const restore = mockFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(Object.keys(body).sort(), ["destinations", "origins", "travelMode"]);
    if (body.travelMode === "BICYCLE") {
      assert.deepEqual(body.origins, [{ waypoint: { address: "Member home" } }, { waypoint: { address: "Birth centre" } }]);
    } else {
      assert.deepEqual(body.origins, [{ waypoint: { address: "Birth centre" } }]);
    }
    assert.deepEqual(body.destinations, [{ waypoint: { address: "Patient one" } }, { waypoint: { address: "Patient two" } }]);
    return Response.json(body.origins.flatMap((origin: { waypoint: { address: string } }, originIndex: number) =>
      body.destinations.map((_destination: unknown, destinationIndex: number) => ({
        originIndex, destinationIndex, condition: "ROUTE_EXISTS",
        duration: `${origin.waypoint.address === "Member home" ? 60 : body.travelMode === "BICYCLE" ? 120 + destinationIndex * 120 : 180}s`,
      })),
    ));
  });
  try {
    // when
    const result = await calculateWithProvider(input, googleRoutesProvider("test-key"), 625);
    // then
    assert.equal(result.routeLookup.elementCount, 6);
    assert.deepEqual(result.birthCentreTravelTimes, [
      { patientId: "p1", seconds: 120, travelMode: "BICYCLE" },
      { patientId: "p2", seconds: 180, travelMode: "TRANSIT" },
    ]);
    assert.deepEqual(result.candidateTravelCosts.map((cost) => cost.meanSeconds), [60, 60]);
    assert.deepEqual(result.assignments, [{ patientId: "p1", teamId: "team" }, { patientId: "p2", teamId: "team" }]);
  } finally {
    restore();
  }
});

test("Google duration strings are parsed safely", () => {
  assert.equal(parseDurationSeconds("60s"), 60);
  assert.equal(parseDurationSeconds("1.5s"), 1.5);
  assert.equal(parseDurationSeconds("1m30s"), 90);
  assert.equal(parseDurationSeconds("1h2m3s"), 3723);
  assert.equal(parseDurationSeconds("100ms"), 0.1);
  assert.equal(parseDurationSeconds("invalid"), null);
  assert.equal(parseDurationSeconds("1s2"), null);
  assert.equal(parseDurationSeconds("-1s"), null);
});

test("an unavailable birth-centre route is shown as unavailable without blocking assignment", async () => {
  // given
  const input = request(
    [{ id: "team", minPatients: 0, maxPatients: 1, members: [{ id: "member", location: { address: "Member home" }, travelMode: "BICYCLE" }] }],
    [{ id: "patient", location: { address: "Patient home" }, parity: "primiparous", eligiblePec100: false }],
  );
  input.settings.birthCentre = { placeId: "centre-place" };
  const restore = mockFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { travelMode: string };
    return Response.json(
      body.travelMode === "BICYCLE"
        ? [
            { originIndex: 0, destinationIndex: 0, duration: "60s", condition: "ROUTE_EXISTS" },
            { originIndex: 1, destinationIndex: 0, condition: "ROUTE_NOT_FOUND" },
          ]
        : [{ originIndex: 0, destinationIndex: 0, condition: "ROUTE_NOT_FOUND" }],
    );
  });
  try {
    // when
    const result = await calculateWithProvider(input, googleRoutesProvider("test-key"), 625);
    // then
    assert.equal(result.resultStatus, "optimal");
    assert.deepEqual(result.birthCentreTravelTimes, [{ patientId: "patient", seconds: null }]);
    assert.deepEqual(result.unresolvedRoutes, []);
    assert.deepEqual(result.assignments, [{ patientId: "patient", teamId: "team" }]);
  } finally {
    restore();
  }
});
