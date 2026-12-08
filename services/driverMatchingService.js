// server/services/driverMatchingService.js
// Phase 6: Intelligent Driver Discovery, Scoring, Hungarian Multi-Group Assignment, & Atomic Dispatch.

const User = require("../models/User");
const RideSession = require("../models/RideSession");
const RideRequest = require("../models/RideRequest");
const { haversineKm, isValidCoord } = require("./clusteringService");
const { directionCosineSimilarity } = require("./matchingService");

const DRIVER_SEARCH_RADIUS_METERS = 5000;
const OFFER_TTL_MS = 45 * 1000; // 45s driver response window before next driver fallback
const URBAN_AVG_SPEED_KMH = 24;

function getVehicleCapacity(driver) {
  if (Number(driver?.vehicleCapacity) > 0) return Number(driver.vehicleCapacity);
  const vt = driver?.vehicleType || "Auto";
  if (vt === "Auto") return 3;
  return 4;
}

function estimateDriverEtaMinutes(distanceKm) {
  return Math.max(2, Math.round((Number(distanceKm) / URBAN_AVG_SPEED_KMH) * 60));
}

/**
 * Score an eligible driver for a ride session/group (0..100).
 */
function scoreDriverForGroup(driver, groupContext) {
  const driverCoords = driver.lastLocation?.coordinates;
  const driverLat = Array.isArray(driverCoords) ? Number(driverCoords[1]) : Number(driver.lat);
  const driverLng = Array.isArray(driverCoords) ? Number(driverCoords[0]) : Number(driver.lng);

  if (!isValidCoord(driverLat, driverLng)) {
    return { eligible: false, reason: "Driver location unavailable", score: 0 };
  }

  const pickupLat = Number(groupContext.pickupLat);
  const pickupLng = Number(groupContext.pickupLng);
  if (!isValidCoord(pickupLat, pickupLng)) {
    return { eligible: false, reason: "Pickup coordinates unavailable", score: 0 };
  }

  const passengerCount = Math.max(1, Number(groupContext.passengerCount || 2));
  const capacity = getVehicleCapacity(driver);
  if (capacity < passengerCount) {
    return { eligible: false, reason: `Capacity ${capacity} < ${passengerCount} passengers`, score: 0 };
  }

  if (driver.isDriver === false || driver.driverApproved === false) {
    return { eligible: false, reason: "Driver not approved", score: 0 };
  }
  if (driver.driverAvailability !== "available") {
    return { eligible: false, reason: `Driver is ${driver.driverAvailability}`, score: 0 };
  }

  const maxRadiusKm = Number(groupContext.maxRadiusKm || DRIVER_SEARCH_RADIUS_METERS / 1000);
  const distanceKm = haversineKm(driverLat, driverLng, pickupLat, pickupLng);
  if (distanceKm > maxRadiusKm) {
    return { eligible: false, reason: `Too far (${distanceKm.toFixed(2)} km)`, score: 0 };
  }

  const etaMinutes = estimateDriverEtaMinutes(distanceKm);
  const rating = Number(driver.driverRating || 4.7);

  // 1. Proximity (35%)
  const distanceScore = Math.max(0, 1 - distanceKm / maxRadiusKm);

  // 2. Arrival ETA (25%)
  const etaScore = Math.max(0, 1 - etaMinutes / 20);

  // 3. Driver Rating (20%)
  const ratingScore = Math.max(0, Math.min(1, (rating - 2.5) / 2.5));

  // 4. Capacity & Vehicle Fit (10%) - exact fit / auto preference for <=3 passengers
  const spareSeats = capacity - passengerCount;
  const capacityScore = spareSeats === 0 ? 1 : Math.max(0.7, 1 - spareSeats * 0.15);

  // 5. Route & Destination Compatibility (10%)
  let routeScore = 0.85;
  if (isValidCoord(groupContext.destLat, groupContext.destLng)) {
    // Driver approaching from opposite side vs aligned corridor
    const approachSim = directionCosineSimilarity(
      { lat: driverLat, lng: driverLng },
      { lat: pickupLat, lng: pickupLng },
      { lat: pickupLat, lng: pickupLng },
      { lat: Number(groupContext.destLat), lng: Number(groupContext.destLng) }
    );
    routeScore = Math.max(0.4, (approachSim + 1) / 2);
  }

  const totalScore = Math.round(
    (distanceScore * 0.35 +
      etaScore * 0.25 +
      ratingScore * 0.2 +
      capacityScore * 0.1 +
      routeScore * 0.1) *
      100
  );

  const explanation = `Driver score ${totalScore}/100: ${distanceKm.toFixed(2)} km away (~${etaMinutes} min ETA), rating ${rating.toFixed(1)}★, ${driver.vehicleType || "Auto"} (${capacity} seats).`;

  return {
    eligible: true,
    score: totalScore,
    distanceKm: Number(distanceKm.toFixed(2)),
    etaMinutes,
    rating,
    capacity,
    breakdown: {
      distance: Math.round(distanceScore * 100),
      eta: Math.round(etaScore * 100),
      rating: Math.round(ratingScore * 100),
      capacityFit: Math.round(capacityScore * 100),
      routeCompatibility: Math.round(routeScore * 100),
    },
    explanation,
  };
}

/**
 * Hungarian Algorithm (Kuhn-Munkres) for minimum-cost rectangular assignment.
 * Used when matching multiple ride groups and multiple drivers simultaneously.
 * @param {number[][]} costMatrix - N rows (groups) x M cols (drivers)
 * @returns {Array<{ row: number, col: number, cost: number }>}
 */
function solveHungarianAssignment(costMatrix) {
  const nRows = costMatrix.length;
  if (nRows === 0) return [];
  const nCols = costMatrix[0].length;
  if (nCols === 0) return [];

  const n = Math.max(nRows, nCols);
  const INF_PAD = 1e6;
  const a = Array.from({ length: n + 1 }, () => new Array(n + 1).fill(INF_PAD));

  for (let i = 0; i < nRows; i++) {
    for (let j = 0; j < nCols; j++) {
      a[i + 1][j + 1] = Number.isFinite(costMatrix[i][j]) ? costMatrix[i][j] : INF_PAD;
    }
  }

  const u = new Array(n + 1).fill(0);
  const v = new Array(n + 1).fill(0);
  const p = new Array(n + 1).fill(0);
  const way = new Array(n + 1).fill(0);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(n + 1).fill(Infinity);
    const used = new Array(n + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (!used[j]) {
          const cur = a[i0][j] - u[i0] - v[j];
          if (cur < minv[j]) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j] < delta) {
            delta = minv[j];
            j1 = j;
          }
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const rowToCol = new Array(n + 1).fill(-1);
  for (let j = 1; j <= n; j++) {
    if (p[j] > 0) rowToCol[p[j]] = j;
  }

  const assignments = [];
  for (let i = 1; i <= nRows; i++) {
    const col = rowToCol[i] - 1;
    if (col >= 0 && col < nCols && costMatrix[i - 1][col] < INF_PAD / 2) {
      assignments.push({ row: i - 1, col, cost: costMatrix[i - 1][col] });
    }
  }
  return assignments;
}

/**
 * Multi-group optimal assignment using Hungarian Algorithm when >1 groups compete for drivers,
 * and direct top-ranked match when there is only 1 group.
 */
function assignDriversToGroups(groups = [], drivers = []) {
  if (!groups.length || !drivers.length) return [];

  if (groups.length === 1) {
    const g = groups[0];
    const ranked = drivers
      .map((d) => ({ driver: d, evalResult: scoreDriverForGroup(d, g) }))
      .filter((x) => x.evalResult.eligible)
      .sort((a, b) => b.evalResult.score - a.evalResult.score);
    if (!ranked.length) return [];
    return [{ group: g, driver: ranked[0].driver, evaluation: ranked[0].evalResult, algorithm: "ranked_greedy" }];
  }

  const INELIGIBLE_COST = 1e6;
  const evalGrid = groups.map((g) => drivers.map((d) => scoreDriverForGroup(d, g)));
  const costMatrix = evalGrid.map((row) =>
    row.map((ev) => (ev.eligible ? 100 - ev.score : INELIGIBLE_COST))
  );

  const pairs = solveHungarianAssignment(costMatrix);
  return pairs.map(({ row, col }) => ({
    group: groups[row],
    driver: drivers[col],
    evaluation: evalGrid[row][col],
    algorithm: "hungarian_optimal",
  }));
}

async function discoverEligibleDriversForSession(session, excludeDriverIds = []) {
  const pickup = session.finalPickupPoint?.lat ? session.finalPickupPoint : session.commonSpot;
  if (!pickup || !isValidCoord(pickup.lat, pickup.lng)) return [];

  const excludeSet = new Set([
    ...(excludeDriverIds || []).map(String),
    ...(session.driverAssignment?.rejectedDriverIds || []).map(String),
    ...(session.driverAssignment?.offeredDriverIds || []).map(String),
  ]);

  const passengerCount = Math.max(2, (session.participants || []).length || 2);
  let candidates = [];
  try {
    candidates = await User.find({
      isDriver: true,
      driverApproved: true,
      driverAvailability: "available",
      lastLocation: {
        $nearSphere: {
          $geometry: { type: "Point", coordinates: [Number(pickup.lng), Number(pickup.lat)] },
          $maxDistance: DRIVER_SEARCH_RADIUS_METERS,
        },
      },
    })
      .select("name phone vehicleType vehicleCapacity vehicleNumber driverRating driverAvailability isDriver driverApproved lastLocation")
      .lean();
  } catch {
    candidates = await User.find({
      isDriver: true,
      driverApproved: true,
      driverAvailability: "available",
    })
      .select("name phone vehicleType vehicleCapacity vehicleNumber driverRating driverAvailability isDriver driverApproved lastLocation")
      .lean();
  }

  const groupContext = {
    pickupLat: pickup.lat,
    pickupLng: pickup.lng,
    destLat: session.destinationLat,
    destLng: session.destinationLng,
    passengerCount,
  };

  return candidates
    .filter((d) => !excludeSet.has(String(d._id)))
    .map((d) => ({
      driver: d,
      evaluation: scoreDriverForGroup(d, groupContext),
    }))
    .filter((x) => x.evaluation.eligible)
    .sort((a, b) => b.evaluation.score - a.evaluation.score);
}

async function dispatchNextDriverOffer(sessionId, io, options = {}) {
  const session = await RideSession.findById(sessionId);
  if (!session) throw new Error("Session not found");

  if (!["agreed", "both_confirmed", "driver_search"].includes(session.status)) {
    throw new Error("Ride must be confirmed by passengers before finding a driver");
  }
  if (session.driverAssignment?.status === "assigned") {
    return { status: "already_assigned", session };
  }

  // When a user explicitly retries after no_drivers (or forceRetry), allow previously timed-out/online drivers again
  if (options.resetTried && session.driverAssignment?.status === "no_drivers") {
    session.driverAssignment.offeredDriverIds = [];
    session.driverAssignment.rejectedDriverIds = [];
  }

  const ranked = await discoverEligibleDriversForSession(session);
  if (ranked.length === 0) {
    session.status = "driver_search";
    session.driverAssignment = {
      ...(session.driverAssignment?.toObject?.() || session.driverAssignment || {}),
      status: "no_drivers",
      currentOfferDriverId: null,
      offerExpiresAt: null,
      explanation: "No eligible available drivers found within 5 km. Ensure an approved driver is Active with location enabled.",
    };
    await session.save();
    if (io) {
      io.to(`ride:${session._id}`).emit("ride:driver_searching", {
        sessionId: session._id,
        status: "no_drivers",
        message: "No eligible drivers nearby right now. Retry once a driver is active.",
      });
    }
    return { status: "no_drivers", session };
  }

  const top = ranked[0];
  const driverId = top.driver._id;
  const offerExpiresAt = new Date(Date.now() + OFFER_TTL_MS);

  session.status = "driver_search";
  session.driverAssignment = {
    ...(session.driverAssignment?.toObject?.() || session.driverAssignment || {}),
    status: "pending_offer",
    currentOfferDriverId: driverId,
    offeredDriverIds: Array.from(
      new Set([...(session.driverAssignment?.offeredDriverIds || []).map(String), String(driverId)])
    ),
    offerExpiresAt,
    score: top.evaluation.score,
    distanceKm: top.evaluation.distanceKm,
    etaMinutes: top.evaluation.etaMinutes,
    explanation: top.evaluation.explanation,
  };
  await session.save();

  const populatedSession = await RideSession.findById(session._id)
    .select("requesterUserId participants")
    .populate("requesterUserId", "name phone")
    .populate("participants", "name phone")
    .lean();
  const passengers = (populatedSession?.participants || []).map((p) => ({
    name: p?.name || "Commuter",
    phone: p?.phone || "",
  }));
  const requesterName =
    populatedSession?.requesterUserId?.name || passengers[0]?.name || "Commuter";
  const pIds = Array.from(
    new Set([
      ...(session.participants || []).map(String),
      session.requesterUserId ? String(session.requesterUserId) : "",
      session.accepterUserId ? String(session.accepterUserId) : "",
    ].filter(Boolean))
  );

  const pickup = session.finalPickupPoint?.lat ? session.finalPickupPoint : session.commonSpot;
  const offerPayload = {
    sessionId: session._id,
    pickup,
    destinationName: session.destinationName || "Metro / Destination",
    requesterName,
    passengerCount: passengers.length || (session.participants || []).length || 2,
    passengers,
    estimatedFare: session.estimatedFare || 60,
    distanceKm: top.evaluation.distanceKm,
    etaMinutes: top.evaluation.etaMinutes,
    score: top.evaluation.score,
    explanation: top.evaluation.explanation,
    offerExpiresAt: offerExpiresAt.toISOString(),
  };

  if (io) {
    io.to(`user:${driverId}`).emit("driver:shared_offer", offerPayload);
    const searchPayload = {
      sessionId: session._id,
      status: "pending_offer",
      etaMinutes: top.evaluation.etaMinutes,
      score: top.evaluation.score,
      message: `Request sent to driver (${top.evaluation.distanceKm} km away, ~${top.evaluation.etaMinutes} min ETA).`,
    };
    io.to(`ride:${session._id}`).emit("ride:driver_searching", searchPayload);
    pIds.forEach((uid) => io.to(`user:${uid}`).emit("ride:driver_searching", searchPayload));
  }

  return { status: "offer_sent", driver: top.driver, evaluation: top.evaluation, session };
}

/**
 * Atomic driver acceptance — prevents two sessions claiming the same driver
 * or two drivers claiming the same session simultaneously.
 */
async function acceptDriverOfferAtomic(sessionId, driverUserId, io) {
  const claimedDriver = await User.findOneAndUpdate(
    {
      _id: driverUserId,
      isDriver: true,
      driverApproved: true,
      driverAvailability: { $in: ["available", "busy"] },
    },
    { $set: { driverAvailability: "on_ride" } },
    { new: true }
  ).select("name phone vehicleType vehicleNumber driverRating");

  if (!claimedDriver) {
    return { ok: false, code: 409, error: "Driver is not available or already assigned to another ride" };
  }

  const otp = Math.floor(100000 + Math.random() * 900000).toString();
  const updatedSession = await RideSession.findOneAndUpdate(
    {
      _id: sessionId,
      status: { $in: ["driver_search", "both_confirmed", "agreed"] },
      "driverAssignment.status": "pending_offer",
      "driverAssignment.currentOfferDriverId": driverUserId,
    },
    {
      $set: {
        status: "driver_assigned",
        "driverAssignment.status": "assigned",
        "driverAssignment.driverId": claimedDriver._id,
        "driverAssignment.driverName": claimedDriver.name || "Driver",
        "driverAssignment.driverPhone": claimedDriver.phone || "",
        "driverAssignment.vehicleType": claimedDriver.vehicleType || "Auto",
        "driverAssignment.vehicleNumber": claimedDriver.vehicleNumber || "",
        "driverAssignment.driverRating": claimedDriver.driverRating || 4.7,
        "driverAssignment.assignedAt": new Date(),
        "driverAssignment.offerExpiresAt": null,
        "driverAssignment.otp": otp,
      },
    },
    { new: true }
  );

  if (!updatedSession) {
    // Rollback driver availability atomically
    await User.updateOne(
      { _id: driverUserId, driverAvailability: "on_ride" },
      { $set: { driverAvailability: "available" } }
    );
    return { ok: false, code: 409, error: "Offer expired or already assigned to another driver" };
  }

  // Update linked RideRequests
  const participantList = updatedSession.participants?.length
    ? updatedSession.participants
    : [updatedSession.requesterUserId, updatedSession.accepterUserId];
  await RideRequest.updateMany(
    {
      $or: [
        { _id: updatedSession.requesterRequestId },
        { user: { $in: participantList }, status: { $in: ["matched", "driver_search"] } },
      ],
    },
    { $set: { status: "driver_assigned" } }
  );

  const assignmentPayload = {
    sessionId: updatedSession._id,
    driver: {
      _id: claimedDriver._id,
      name: claimedDriver.name,
      phone: claimedDriver.phone,
      vehicleType: claimedDriver.vehicleType || "Auto",
      vehicleNumber: claimedDriver.vehicleNumber || "",
      rating: claimedDriver.driverRating || 4.7,
    },
    etaMinutes: updatedSession.driverAssignment?.etaMinutes,
    distanceKm: updatedSession.driverAssignment?.distanceKm,
    score: updatedSession.driverAssignment?.score,
    explanation: updatedSession.driverAssignment?.explanation,
    otp,
  };

  if (io) {
    io.to(`ride:${updatedSession._id}`).emit("ride:driver_assigned", assignmentPayload);
    participantList.forEach((uid) => {
      io.to(`user:${uid}`).emit("ride:driver_assigned", assignmentPayload);
    });
  }

  return { ok: true, session: updatedSession, assignment: assignmentPayload };
}

async function rejectDriverOfferAndFallback(sessionId, driverUserId, io) {
  const updated = await RideSession.findOneAndUpdate(
    {
      _id: sessionId,
      "driverAssignment.currentOfferDriverId": driverUserId,
      "driverAssignment.status": "pending_offer",
    },
    {
      $addToSet: { "driverAssignment.rejectedDriverIds": driverUserId },
      $set: {
        "driverAssignment.currentOfferDriverId": null,
        "driverAssignment.offerExpiresAt": null,
      },
    },
    { new: true }
  );

  if (!updated) {
    return { ok: false, code: 404, error: "Active driver offer not found" };
  }

  const nextResult = await dispatchNextDriverOffer(sessionId, io);
  return { ok: true, nextResult };
}

async function processDriverOfferTimeouts(io) {
  const now = new Date();
  const expiredOffers = await RideSession.find({
    status: "driver_search",
    "driverAssignment.status": "pending_offer",
    "driverAssignment.offerExpiresAt": { $ne: null, $lte: now },
  }).select("_id driverAssignment.currentOfferDriverId");

  for (const sess of expiredOffers) {
    const timedOutDriverId = sess.driverAssignment?.currentOfferDriverId;
    if (io && timedOutDriverId) {
      io.to(`user:${timedOutDriverId}`).emit("driver:offer_expired", { sessionId: sess._id });
    }
    await RideSession.updateOne(
      { _id: sess._id },
      {
        $addToSet: timedOutDriverId ? { "driverAssignment.rejectedDriverIds": timedOutDriverId } : {},
        $set: {
          "driverAssignment.currentOfferDriverId": null,
          "driverAssignment.offerExpiresAt": null,
        },
      }
    );
    try {
      await dispatchNextDriverOffer(sess._id, io);
    } catch (err) {
      console.warn("Driver timeout fallback failed:", err.message);
    }
  }
}

module.exports = {
  DRIVER_SEARCH_RADIUS_METERS,
  OFFER_TTL_MS,
  getVehicleCapacity,
  estimateDriverEtaMinutes,
  scoreDriverForGroup,
  solveHungarianAssignment,
  assignDriversToGroups,
  discoverEligibleDriversForSession,
  dispatchNextDriverOffer,
  acceptDriverOfferAtomic,
  rejectDriverOfferAndFallback,
  processDriverOfferTimeouts,
};
