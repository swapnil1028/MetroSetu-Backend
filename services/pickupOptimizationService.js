// server/services/pickupOptimizationService.js
// Phase 5: Smart Pickup Point Optimization
// - Haversine distance
// - Geometric median via Weiszfeld algorithm
// - Candidate pickup generation (Google Places/Directions/Geocode when configured + deterministic fallback)
// - Metro exit compatibility, road accessibility, safety & convenience scoring
// - Weighted multi-criteria suitability score + explainable recommendation

const axios = require("axios");
const { metroStations } = require("../data/metroStations");
const { haversineMeters, computeCentroid, isValidCoord } = require("./clusteringService");

const WALKING_SPEED_M_PER_MIN = 80; // ~4.8 km/h average pedestrian speed
const DEFAULT_MAX_WALKING_METERS = 800;

/**
 * Weiszfeld iterative algorithm for Geometric Median (Fermat-Weber point).
 * Minimizes sum of Euclidean/geodesic distances to all passenger origins.
 */
function computeGeometricMedian(points, options = {}) {
  const valid = (points || []).filter((p) => isValidCoord(p.lat, p.lng));
  if (valid.length === 0) return null;
  if (valid.length === 1) return { lat: Number(valid[0].lat), lng: Number(valid[0].lng) };

  const maxIterations = options.maxIterations || 80;
  const toleranceDeg = options.toleranceDeg || 1e-6;

  let current = computeCentroid(valid);

  for (let iter = 0; iter < maxIterations; iter++) {
    let numLat = 0;
    let numLng = 0;
    let denom = 0;
    let snapped = null;

    for (const p of valid) {
      const weight = Number(p.weight) > 0 ? Number(p.weight) : 1;
      const distM = haversineMeters(current.lat, current.lng, p.lat, p.lng);
      if (distM < 1e-3) {
        // Singularity guard: point coincides with a passenger origin
        snapped = { lat: Number(p.lat), lng: Number(p.lng) };
        break;
      }
      const w = weight / distM;
      numLat += w * Number(p.lat);
      numLng += w * Number(p.lng);
      denom += w;
    }

    if (snapped) {
      current = snapped;
      break;
    }
    if (denom === 0) break;

    const next = { lat: numLat / denom, lng: numLng / denom };
    const shift = Math.hypot(next.lat - current.lat, next.lng - current.lng);
    current = next;
    if (shift < toleranceDeg) break;
  }

  return {
    lat: Number(current.lat.toFixed(6)),
    lng: Number(current.lng.toFixed(6)),
  };
}

function estimateWalkFallback(from, to) {
  const straightM = haversineMeters(from.lat, from.lng, to.lat, to.lng);
  // Urban pedestrian grid detour factor (~1.25x straight line)
  const walkMeters = Math.round(straightM * 1.25);
  const etaMinutes = Math.max(1, Math.round(walkMeters / WALKING_SPEED_M_PER_MIN));
  return { distanceMeters: walkMeters, walkingEtaMinutes: etaMinutes, method: "geographical_fallback" };
}

async function fetchGooglePlacesCandidates(center, apiKey) {
  if (!apiKey || !isValidCoord(center.lat, center.lng)) return [];
  try {
    const url = `https://maps.googleapis.com/maps/api/place/nearbysearch/json?location=${center.lat},${center.lng}&radius=600&type=transit_station&key=${apiKey}`;
    const { data } = await axios.get(url, { timeout: 3500 });
    if (data?.status !== "OK" || !Array.isArray(data.results)) return [];
    return data.results.slice(0, 4).map((place) => ({
      lat: place.geometry?.location?.lat,
      lng: place.geometry?.location?.lng,
      name: place.name || "Transit Pickup Stop",
      address: place.vicinity || place.name || "",
      kind: "public_transit_hub",
      roadAccessibility: 0.92,
      convenience: 0.92,
      isPublicLandmark: true,
      source: "google_places",
    })).filter((c) => isValidCoord(c.lat, c.lng));
  } catch {
    return [];
  }
}

async function reverseGeocodeCandidate(lat, lng, apiKey) {
  if (!apiKey || !isValidCoord(lat, lng)) {
    return {
      name: "Recommended Pickup Point",
      address: `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`,
      roadAccessibility: 0.72,
      source: "geographical_fallback",
    };
  }
  try {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${apiKey}`;
    const { data } = await axios.get(url, { timeout: 3500 });
    const results = data?.results || [];
    if (results.length === 0) {
      return {
        name: "Recommended Pickup Point",
        address: `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`,
        roadAccessibility: 0.72,
        source: "geographical_fallback",
      };
    }
    const preferred =
      results.find((r) => r.types?.includes("route")) ||
      results.find((r) => r.types?.includes("intersection")) ||
      results.find((r) => r.types?.includes("transit_station")) ||
      results.find((r) => r.types?.includes("point_of_interest")) ||
      results[0];
    const hasRoadType = preferred.types?.some((t) =>
      ["route", "intersection", "street_address", "transit_station", "bus_station"].includes(t)
    );
    return {
      lat: preferred.geometry?.location?.lat ?? lat,
      lng: preferred.geometry?.location?.lng ?? lng,
      name: preferred.address_components?.[0]?.long_name || "Main Road Pickup",
      address: preferred.formatted_address || `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`,
      roadAccessibility: hasRoadType ? 0.94 : 0.8,
      source: "google_geocode",
    };
  } catch {
    return {
      name: "Recommended Pickup Point",
      address: `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`,
      roadAccessibility: 0.72,
      source: "geographical_fallback",
    };
  }
}

async function fetchWalkingMetricsGoogle(passengers, candidate, apiKey) {
  if (!apiKey || passengers.length === 0) return null;
  try {
    const origins = passengers.map((p) => `${p.lat},${p.lng}`).join("|");
    const dest = `${candidate.lat},${candidate.lng}`;
    const url = `https://maps.googleapis.com/maps/api/distancematrix/json?origins=${encodeURIComponent(origins)}&destinations=${encodeURIComponent(dest)}&mode=walking&units=metric&key=${apiKey}`;
    const { data } = await axios.get(url, { timeout: 3500 });
    if (data?.status !== "OK" || !Array.isArray(data.rows)) return null;
    const walks = [];
    for (let i = 0; i < passengers.length; i++) {
      const el = data.rows[i]?.elements?.[0];
      if (!el || el.status !== "OK") return null;
      const distM = Number(el.distance?.value ?? 0);
      const durMin = Math.max(1, Math.round(Number(el.duration?.value ?? 60) / 60));
      walks.push({
        distanceMeters: distM,
        walkingEtaMinutes: durMin,
        method: "google_directions_walking",
      });
    }
    return walks;
  } catch {
    return null;
  }
}

function findCompatibleMetroExitCandidates(center, destinationCoords) {
  const candidates = [];
  for (const st of metroStations) {
    const distFromCenter = haversineMeters(center.lat, center.lng, st.lat, st.lng);
    const distFromDest = destinationCoords
      ? haversineMeters(destinationCoords.lat, destinationCoords.lng, st.lat, st.lng)
      : Infinity;
    if (distFromCenter <= 1200 || distFromDest <= 400) {
      const exitLabel = st.exits?.[0] || `${st.name} Metro Exit`;
      candidates.push({
        lat: st.lat,
        lng: st.lng,
        name: `${st.name} (${exitLabel})`,
        address: `${st.name} Metro Station, ${st.line}, Pune`,
        kind: "metro_exit",
        roadAccessibility: 0.96,
        convenience: 0.95,
        isPublicLandmark: true,
        metroStationCompatible: true,
        source: "metro_station_catalog",
      });
    }
  }
  return candidates.slice(0, 3);
}

function buildDirectionalCandidate(median, destinationCoords) {
  if (!destinationCoords || !isValidCoord(destinationCoords.lat, destinationCoords.lng)) return null;
  // Nudge 150m from median toward destination so riders don't backtrack
  const distToDest = haversineMeters(median.lat, median.lng, destinationCoords.lat, destinationCoords.lng);
  if (distToDest < 200) return null;
  const fraction = Math.min(0.2, 150 / distToDest);
  const lat = Number((median.lat + (destinationCoords.lat - median.lat) * fraction).toFixed(6));
  const lng = Number((median.lng + (destinationCoords.lng - median.lng) * fraction).toFixed(6));
  return {
    lat,
    lng,
    name: "Route-Aligned Pickup Point",
    address: `${lat.toFixed(5)}, ${lng.toFixed(5)} (along route toward destination)`,
    kind: "route_aligned",
    roadAccessibility: 0.82,
    convenience: 0.8,
    isPublicLandmark: false,
    source: "geographical_fallback",
  };
}

/**
 * Compute and rank optimal pickup point for a group of passengers.
 */
async function optimizePickupPoint({
  passengers = [],
  destination = null,
  maxWalkingMeters = DEFAULT_MAX_WALKING_METERS,
  googleApiKey = process.env.GOOGLE_MAPS_API_KEY,
}) {
  const validPassengers = (passengers || []).filter((p) => isValidCoord(p.lat, p.lng));
  if (validPassengers.length === 0) {
    throw new Error("At least one valid passenger coordinate is required for pickup optimization");
  }

  const destCoords =
    destination && isValidCoord(destination.lat, destination.lng)
      ? { lat: Number(destination.lat), lng: Number(destination.lng) }
      : null;

  const geometricMedian = computeGeometricMedian(validPassengers);
  const centroid = computeCentroid(validPassengers);

  // Build candidate pool
  const rawCandidates = [];

  const medianGeo = await reverseGeocodeCandidate(geometricMedian.lat, geometricMedian.lng, googleApiKey);
  rawCandidates.push({
    lat: medianGeo.lat || geometricMedian.lat,
    lng: medianGeo.lng || geometricMedian.lng,
    name: medianGeo.name === "Recommended Pickup Point" ? "Optimal Midpoint Pickup" : medianGeo.name,
    address: medianGeo.address,
    kind: "geometric_median",
    roadAccessibility: medianGeo.roadAccessibility ?? 0.8,
    convenience: 0.84,
    isPublicLandmark: medianGeo.source === "google_geocode",
    source: medianGeo.source,
  });

  if (haversineMeters(centroid.lat, centroid.lng, geometricMedian.lat, geometricMedian.lng) > 35) {
    rawCandidates.push({
      lat: centroid.lat,
      lng: centroid.lng,
      name: "Group Centroid Spot",
      address: `${centroid.lat.toFixed(5)}, ${centroid.lng.toFixed(5)}`,
      kind: "centroid",
      roadAccessibility: 0.74,
      convenience: 0.76,
      isPublicLandmark: false,
      source: "geographical_fallback",
    });
  }

  const directional = buildDirectionalCandidate(geometricMedian, destCoords);
  if (directional) rawCandidates.push(directional);

  const metroCandidates = findCompatibleMetroExitCandidates(geometricMedian, destCoords);
  rawCandidates.push(...metroCandidates);

  const placesCandidates = await fetchGooglePlacesCandidates(geometricMedian, googleApiKey);
  rawCandidates.push(...placesCandidates);

  // Deduplicate candidates within 30m of each other
  const candidates = [];
  for (const cand of rawCandidates) {
    if (!isValidCoord(cand.lat, cand.lng)) continue;
    const dup = candidates.some((existing) => haversineMeters(existing.lat, existing.lng, cand.lat, cand.lng) < 30);
    if (!dup) candidates.push(cand);
  }

  const medianToDestMeters = destCoords
    ? haversineMeters(geometricMedian.lat, geometricMedian.lng, destCoords.lat, destCoords.lng)
    : null;

  // Evaluate each candidate
  const evaluated = [];
  for (const cand of candidates) {
    const googleWalks = await fetchWalkingMetricsGoogle(validPassengers, cand, googleApiKey);
    const passengerWalks = validPassengers.map((p, idx) => {
      const walk = googleWalks ? googleWalks[idx] : estimateWalkFallback(p, cand);
      return {
        userId: p.userId || null,
        name: p.name || `Passenger ${idx + 1}`,
        distanceMeters: walk.distanceMeters,
        walkingEtaMinutes: walk.walkingEtaMinutes,
        exceedsMaxWalk: walk.distanceMeters > maxWalkingMeters,
        method: walk.method,
      };
    });

    const totalWalkMeters = passengerWalks.reduce((s, w) => s + w.distanceMeters, 0);
    const avgWalkMeters = totalWalkMeters / passengerWalks.length;
    const maxWalkMeters = Math.max(...passengerWalks.map((w) => w.distanceMeters));

    // Criterion 1: Total/average walking distance (0.30)
    const totalWalkScore = Math.max(0, 1 - avgWalkMeters / (maxWalkingMeters * 1.35));

    // Criterion 2: Max individual walking distance & fairness constraint (0.25)
    let maxWalkScore = Math.max(0, 1 - maxWalkMeters / (maxWalkingMeters * 1.25));
    if (maxWalkMeters > maxWalkingMeters) {
      maxWalkScore *= 0.45; // strong constraint penalty when someone walks beyond maxWalkingMeters
    }

    // Criterion 3: Road accessibility (0.20)
    const roadAccessScore = cand.roadAccessibility ?? 0.75;

    // Criterion 4: Pickup convenience & safety (public landmark / metro exit) (0.15)
    const convenienceScore = cand.convenience ?? (cand.isPublicLandmark ? 0.9 : 0.72);

    // Criterion 5: Route compatibility toward destination (0.10)
    let routeCompatScore = 0.8;
    if (destCoords && medianToDestMeters != null) {
      const candToDestMeters = haversineMeters(cand.lat, cand.lng, destCoords.lat, destCoords.lng);
      const delta = candToDestMeters - medianToDestMeters;
      routeCompatScore = Math.max(0.2, Math.min(1, 0.85 - delta / 1000));
    }

    const weightedScore = Math.round(
      (totalWalkScore * 0.3 +
        maxWalkScore * 0.25 +
        roadAccessScore * 0.2 +
        convenienceScore * 0.15 +
        routeCompatScore * 0.1) *
        100
    );

    const withinLimitCount = passengerWalks.filter((w) => !w.exceedsMaxWalk).length;
    const explanationParts = [
      `Average walk ${Math.round(avgWalkMeters)}m (max ${Math.round(maxWalkMeters)}m)`,
      `${withinLimitCount}/${passengerWalks.length} riders within ${maxWalkingMeters}m walk limit`,
    ];
    if (cand.metroStationCompatible) explanationParts.push("aligned with metro station exit");
    else if (cand.isPublicLandmark) explanationParts.push("public accessible pickup landmark");
    else if (cand.kind === "route_aligned") explanationParts.push("positioned along destination corridor");

    evaluated.push({
      ...cand,
      score: weightedScore,
      totalWalkMeters,
      avgWalkMeters: Math.round(avgWalkMeters),
      maxWalkMeters,
      passengerWalks,
      scoreBreakdown: {
        totalWalking: Math.round(totalWalkScore * 100),
        maxWalkingFairness: Math.round(maxWalkScore * 100),
        roadAccessibility: Math.round(roadAccessScore * 100),
        convenienceSafety: Math.round(convenienceScore * 100),
        routeCompatibility: Math.round(routeCompatScore * 100),
      },
      explanation: `Score ${weightedScore}/100 (${explanationParts.join("; ")}).`,
    });
  }

  evaluated.sort((a, b) => b.score - a.score);
  const recommended = evaluated[0];
  const alternatives = evaluated.slice(1, 4).map((alt) => ({
    lat: alt.lat,
    lng: alt.lng,
    name: alt.name,
    address: alt.address,
    kind: alt.kind,
    score: alt.score,
    avgWalkMeters: alt.avgWalkMeters,
    maxWalkMeters: alt.maxWalkMeters,
    explanation: alt.explanation,
    source: alt.source,
  }));

  return {
    recommended: {
      lat: recommended.lat,
      lng: recommended.lng,
      name: recommended.name,
      address: recommended.address,
      kind: recommended.kind,
      source: recommended.source,
      metroStationCompatible: Boolean(recommended.metroStationCompatible),
    },
    geometricMedian,
    passengerWalks: recommended.passengerWalks,
    score: recommended.score,
    scoreBreakdown: recommended.scoreBreakdown,
    alternatives,
    explanation: recommended.explanation,
    maxWalkingMeters,
    source: recommended.source,
  };
}

module.exports = {
  WALKING_SPEED_M_PER_MIN,
  DEFAULT_MAX_WALKING_METERS,
  computeGeometricMedian,
  estimateWalkFallback,
  optimizePickupPoint,
};
