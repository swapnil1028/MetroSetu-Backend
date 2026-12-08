// server/services/matchingService.js
// Passenger compatibility scoring & explainable ride matching.

const { haversineKm, isValidCoord } = require("./clusteringService");

function getDestinationCoords(reqDoc) {
  const lat = reqDoc?.destination?.destinationLat ?? reqDoc?.metroLat ?? reqDoc?.destinationLat ?? null;
  const lng = reqDoc?.destination?.destinationLng ?? reqDoc?.metroLng ?? reqDoc?.destinationLng ?? null;
  if (isValidCoord(lat, lng)) return { lat: Number(lat), lng: Number(lng) };
  return null;
}

function getDestinationLabel(reqDoc) {
  return (
    reqDoc?.destination?.destinationName ||
    reqDoc?.metroName ||
    reqDoc?.destinationName ||
    ""
  ).trim();
}

function directionCosineSimilarity(srcA, dstA, srcB, dstB) {
  if (!dstA || !dstB) return 0.85; // neutral-positive when destination coords omitted
  const ax = dstA.lng - srcA.lng;
  const ay = dstA.lat - srcA.lat;
  const bx = dstB.lng - srcB.lng;
  const by = dstB.lat - srcB.lat;
  const magA = Math.hypot(ax, ay);
  const magB = Math.hypot(bx, by);
  if (magA === 0 || magB === 0) return 0.85;
  return Math.max(-1, Math.min(1, (ax * bx + ay * by) / (magA * magB)));
}

/**
 * Compute an explainable compatibility score (0..100) between requester and candidate.
 */
function scorePassengerCompatibility(reqA, reqB, options = {}) {
  const maxRadiusKm = options.maxRadiusKm || 2.0;
  const maxTimeDiffMin = options.maxTimeDiffMin || 30;

  const srcA = { lat: Number(reqA.sourceLat), lng: Number(reqA.sourceLng) };
  const srcB = { lat: Number(reqB.sourceLat), lng: Number(reqB.sourceLng) };
  const pickupDistKm = haversineKm(srcA.lat, srcA.lng, srcB.lat, srcB.lng);

  // 1. Spatial proximity (35%)
  const proximityScore = Math.max(0, 1 - pickupDistKm / maxRadiusKm);

  // 2. Destination & direction overlap (35%)
  const dstA = getDestinationCoords(reqA);
  const dstB = getDestinationCoords(reqB);
  const labelA = getDestinationLabel(reqA).toLowerCase();
  const labelB = getDestinationLabel(reqB).toLowerCase();

  let dirSim = directionCosineSimilarity(srcA, dstA, srcB, dstB);
  let destDistKm = null;
  if (dstA && dstB) {
    destDistKm = haversineKm(dstA.lat, dstA.lng, dstB.lat, dstB.lng);
  }
  let routeScore = Math.max(0, (dirSim + 1) / 2);
  if (labelA && labelB && labelA === labelB) {
    routeScore = Math.max(routeScore, 0.95);
  } else if (destDistKm != null && destDistKm <= 1.5) {
    routeScore = Math.max(routeScore, 0.9);
  }

  // 3. Departure time compatibility (20%)
  let timeDiffMin = 0;
  if (reqA.departureTime && reqB.departureTime) {
    timeDiffMin = Math.abs(new Date(reqA.departureTime) - new Date(reqB.departureTime)) / 60000;
  }
  const timeScore = Math.max(0, 1 - timeDiffMin / maxTimeDiffMin);

  // 4. Safety & preference alignment (10%)
  const womenConstraintOk =
    (!reqA.womenOnly || reqB.userGender === "Female" || reqB.user?.gender === "Female") &&
    (!reqB.womenOnly || reqA.userGender === "Female" || reqA.user?.gender === "Female");
  const preferenceScore = womenConstraintOk ? 1 : 0;

  const totalScore = Math.round(
    (proximityScore * 0.35 + routeScore * 0.35 + timeScore * 0.2 + preferenceScore * 0.1) * 100
  );

  const reasons = [];
  if (pickupDistKm <= 0.6) reasons.push(`very close pickup (${pickupDistKm.toFixed(2)} km away)`);
  else reasons.push(`nearby pickup (${pickupDistKm.toFixed(2)} km away)`);

  if (labelA && labelB && labelA === labelB) {
    reasons.push(`heading to the same destination (${getDestinationLabel(reqB)})`);
  } else if (dirSim >= 0.7) {
    reasons.push("strong route direction overlap");
  } else if (dirSim >= 0.45) {
    reasons.push("compatible travel direction");
  }

  if (timeDiffMin <= 10) reasons.push("matching departure window");
  else if (timeDiffMin <= 25) reasons.push(`${Math.round(timeDiffMin)} min departure difference`);

  if ((reqA.womenOnly || reqB.womenOnly) && womenConstraintOk) {
    reasons.push("satisfies women-only safety preference");
  }

  return {
    compatible: womenConstraintOk && pickupDistKm <= maxRadiusKm + 0.01 && dirSim >= 0.4,
    score: totalScore,
    pickupDistanceKm: Number(pickupDistKm.toFixed(2)),
    directionSimilarity: Number(dirSim.toFixed(2)),
    timeDiffMinutes: Math.round(timeDiffMin),
    breakdown: {
      proximity: Math.round(proximityScore * 100),
      routeOverlap: Math.round(routeScore * 100),
      timeAlignment: Math.round(timeScore * 100),
      safetyPreference: Math.round(preferenceScore * 100),
    },
    explanation: `Match score ${totalScore}/100: ${reasons.join(", ")}.`,
  };
}

module.exports = {
  getDestinationCoords,
  getDestinationLabel,
  directionCosineSimilarity,
  scorePassengerCompatibility,
};
