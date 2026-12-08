// server/tests/intelligence.test.js
// Unit & service tests for Phases 3, 5, 6, and 7 intelligence algorithms.
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  haversineKm,
  haversineMeters,
  runDBSCAN,
  isValidCoord,
} = require("../services/clusteringService");
const { scorePassengerCompatibility } = require("../services/matchingService");
const {
  computeGeometricMedian,
  optimizePickupPoint,
} = require("../services/pickupOptimizationService");
const {
  scoreDriverForGroup,
  solveHungarianAssignment,
  assignDriversToGroups,
} = require("../services/driverMatchingService");
const {
  findMetroStationsTool,
  getMetroRouteAdviceTool,
  estimateSharedFareTool,
  detectIntents,
} = require("../services/aiAssistantService");

test("clusteringService: coordinate validation & DBSCAN clusters nearby riders", () => {
  assert.equal(isValidCoord(18.5018, 73.8585), true);
  assert.equal(isValidCoord(0, 0), false);
  assert.equal(isValidCoord(95, 73.8), false);

  const km = haversineKm(18.5018, 73.8585, 18.5282, 73.8567);
  assert.ok(km > 2.5 && km < 3.5);

  const items = [
    { requestId: "1", lat: 18.5018, lng: 73.8585, destinationName: "Kondhwa" },
    { requestId: "2", lat: 18.5024, lng: 73.8591, destinationName: "Kondhwa" },
    { requestId: "3", lat: 18.5030, lng: 73.8580, destinationName: "Kondhwa" },
    { requestId: "4", lat: 18.6280, lng: 73.7997, destinationName: "PCMC" }, // far outlier
  ];
  const { clusters, noise } = runDBSCAN(items, { epsilonMeters: 500, minPoints: 2 });
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].count, 3);
  assert.equal(clusters[0].destinationName, "Kondhwa");
  assert.equal(noise.length, 1);
});

test("matchingService: compatibility scoring enforces womenOnly & direction", () => {
  const baseReq = {
    sourceLat: 18.5018,
    sourceLng: 73.8585,
    destination: { destinationName: "Kondhwa", destinationLat: 18.469, destinationLng: 73.890 },
    departureTime: new Date().toISOString(),
    womenOnly: true,
    userGender: "Female",
  };
  const goodMatch = {
    sourceLat: 18.503,
    sourceLng: 73.859,
    destination: { destinationName: "Kondhwa", destinationLat: 18.469, destinationLng: 73.890 },
    departureTime: new Date(Date.now() + 5 * 60000).toISOString(),
    womenOnly: false,
    userGender: "Female",
  };
  const maleCandidate = { ...goodMatch, userGender: "Male" };

  const resGood = scorePassengerCompatibility(baseReq, goodMatch);
  assert.equal(resGood.compatible, true);
  assert.ok(resGood.score >= 80);

  const resMale = scorePassengerCompatibility(baseReq, maleCandidate);
  assert.equal(resMale.compatible, false);
});

test("pickupOptimizationService: Weiszfeld geometric median & weighted pickup optimization", async () => {
  const passengers = [
    { userId: "u1", name: "Asha", lat: 18.5015, lng: 73.8578 },
    { userId: "u2", name: "Priya", lat: 18.5026, lng: 73.8594 },
    { userId: "u3", name: "Neha", lat: 18.5019, lng: 73.8586 },
  ];
  const median = computeGeometricMedian(passengers);
  assert.ok(isValidCoord(median.lat, median.lng));
  assert.ok(haversineMeters(median.lat, median.lng, 18.5019, 73.8586) < 200);

  const result = await optimizePickupPoint({
    passengers,
    destination: { lat: 18.469, lng: 73.890 },
    googleApiKey: "", // force deterministic fallback
  });
  assert.ok(result.recommended.lat && result.recommended.lng);
  assert.equal(result.passengerWalks.length, 3);
  assert.ok(result.score > 0 && result.score <= 100);
  assert.ok(result.explanation.includes("Score"));
  assert.ok(Array.isArray(result.alternatives));
});

test("driverMatchingService: Hungarian algorithm assigns optimal group-driver pairs", () => {
  const cost = [
    [10, 90],
    [20, 30],
  ];
  // Optimal: row 0 -> col 0 (10), row 1 -> col 1 (30) = 40 < 110
  const pairs = solveHungarianAssignment(cost);
  assert.equal(pairs.length, 2);
  assert.deepEqual(
    pairs.map((p) => [p.row, p.col]),
    [
      [0, 0],
      [1, 1],
    ]
  );

  const drivers = [
    {
      _id: "d1",
      name: "Driver 1",
      isDriver: true,
      driverApproved: true,
      driverAvailability: "available",
      vehicleType: "Auto",
      vehicleCapacity: 3,
      driverRating: 4.9,
      lastLocation: { coordinates: [73.8585, 18.5018] },
    },
    {
      _id: "d2",
      name: "Driver 2",
      isDriver: true,
      driverApproved: true,
      driverAvailability: "available",
      vehicleType: "Auto",
      vehicleCapacity: 3,
      driverRating: 4.4,
      lastLocation: { coordinates: [73.874, 18.5286] },
    },
  ];
  const groups = [
    { sessionId: "s1", pickupLat: 18.5019, pickupLng: 73.8586, passengerCount: 2 },
    { sessionId: "s2", pickupLat: 18.5285, pickupLng: 73.8739, passengerCount: 2 },
  ];
  const assigned = assignDriversToGroups(groups, drivers);
  assert.equal(assigned.length, 2);
  assert.equal(assigned[0].algorithm, "hungarian_optimal");
  assert.equal(String(assigned[0].driver._id), "d1");
  assert.equal(String(assigned[1].driver._id), "d2");

  const smallCapEval = scoreDriverForGroup(
    { ...drivers[0], vehicleCapacity: 1 },
    { pickupLat: 18.5019, pickupLng: 73.8586, passengerCount: 2 }
  );
  assert.equal(smallCapEval.eligible, false);
});

test("aiAssistantService: station lookup, metro route advice, fare estimate, intent detection", () => {
  const stations = findMetroStationsTool({ query: "Swargate" });
  assert.equal(stations[0].name, "Swargate");

  const route = getMetroRouteAdviceTool("Swargate", "Vanaz");
  assert.equal(route.found, true);
  assert.equal(route.interchangeRequired, true);
  assert.equal(route.interchangeStation, "Civil Court (Interchange)");

  const fare = estimateSharedFareTool({ distanceKm: 5, passengers: 3 });
  assert.equal(fare.available, true);
  assert.equal(fare.totalSharedAutoFare, 90);
  assert.equal(fare.perPassengerFare, 30);

  const intents = detectIntents("Why did you recommend this passenger?");
  assert.ok(intents.has("explain_match"));
});
