// server/services/clusteringService.js
// Geospatial utilities + DBSCAN clustering for live shared-auto requests.

const EARTH_RADIUS_KM = 6371;
const EARTH_RADIUS_M = 6371000;

function toRad(deg) {
  return (Number(deg) * Math.PI) / 180;
}

function isValidCoord(lat, lng) {
  const nLat = Number(lat);
  const nLng = Number(lng);
  return (
    Number.isFinite(nLat) &&
    Number.isFinite(nLng) &&
    nLat >= -90 &&
    nLat <= 90 &&
    nLng >= -180 &&
    nLng <= 180 &&
    !(nLat === 0 && nLng === 0)
  );
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRad(Number(lat2) - Number(lat1));
  const dLng = toRad(Number(lng2) - Number(lng1));
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  return haversineKm(lat1, lng1, lat2, lng2) * 1000;
}

function computeCentroid(points) {
  if (!points || points.length === 0) return { lat: 0, lng: 0 };
  const sum = points.reduce(
    (acc, p) => ({ lat: acc.lat + Number(p.lat), lng: acc.lng + Number(p.lng) }),
    { lat: 0, lng: 0 }
  );
  return {
    lat: Number((sum.lat / points.length).toFixed(6)),
    lng: Number((sum.lng / points.length).toFixed(6)),
  };
}

/**
 * DBSCAN clustering on geographical ride requests.
 * @param {Array} items - objects with { lat, lng, ... }
 * @param {Object} options - { epsilonMeters = 600, minPoints = 2 }
 * @returns {{ clusters: Array, noise: Array }}
 */
function runDBSCAN(items = [], options = {}) {
  const epsilonMeters = Number(options.epsilonMeters) > 0 ? Number(options.epsilonMeters) : 600;
  const minPoints = Number(options.minPoints) >= 1 ? Number(options.minPoints) : 2;

  const valid = items.filter((item) => isValidCoord(item.lat, item.lng));
  const n = valid.length;
  const visited = new Array(n).fill(false);
  const clusterIndex = new Array(n).fill(-1);
  const clusters = [];

  function regionQuery(idx) {
    const p = valid[idx];
    const neighbors = [];
    for (let j = 0; j < n; j++) {
      if (haversineMeters(p.lat, p.lng, valid[j].lat, valid[j].lng) <= epsilonMeters) {
        neighbors.push(j);
      }
    }
    return neighbors;
  }

  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    visited[i] = true;
    const neighbors = regionQuery(i);
    if (neighbors.length < minPoints) {
      continue; // noise for now (may be claimed as border point)
    }

    const cid = clusters.length;
    clusterIndex[i] = cid;
    const memberIndices = [i];
    const queue = [...neighbors];

    for (let q = 0; q < queue.length; q++) {
      const nb = queue[q];
      if (!visited[nb]) {
        visited[nb] = true;
        const nbNeighbors = regionQuery(nb);
        if (nbNeighbors.length >= minPoints) {
          for (const candidate of nbNeighbors) {
            if (!queue.includes(candidate)) queue.push(candidate);
          }
        }
      }
      if (clusterIndex[nb] === -1) {
        clusterIndex[nb] = cid;
        memberIndices.push(nb);
      }
    }

    const members = memberIndices.map((m) => valid[m]);
    const center = computeCentroid(members);
    const maxSpreadMeters = members.reduce((mx, m) => {
      const d = haversineMeters(center.lat, center.lng, m.lat, m.lng);
      return Math.max(mx, d);
    }, 0);

    const destinations = members
      .map((m) => (m.destinationName || m.metroName || "").trim())
      .filter(Boolean);
    const destCounts = destinations.reduce((acc, d) => {
      acc[d] = (acc[d] || 0) + 1;
      return acc;
    }, {});
    const primaryDestination =
      Object.entries(destCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || "Shared Zone";

    clusters.push({
      id: `cluster-${cid + 1}`,
      center,
      lat: center.lat,
      lng: center.lng,
      radiusMeters: Math.max(250, Math.round(maxSpreadMeters + 150)),
      count: members.length,
      destinationName: primaryDestination,
      members,
    });
  }

  const noise = [];
  for (let i = 0; i < n; i++) {
    if (clusterIndex[i] === -1) noise.push(valid[i]);
  }

  return { clusters, noise };
}

module.exports = {
  EARTH_RADIUS_KM,
  EARTH_RADIUS_M,
  isValidCoord,
  haversineKm,
  haversineMeters,
  computeCentroid,
  runDBSCAN,
};
