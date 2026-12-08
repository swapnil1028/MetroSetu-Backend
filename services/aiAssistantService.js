// server/services/aiAssistantService.js
// Phase 7: MetroSathi AI — Grounded Natural Language Assistant
// Uses structured backend tools over real MongoDB records + authenticated user context.
// Optionally synthesizes responses via LLM (GEMINI_API_KEY or OPENAI_API_KEY) on backend only,
// with a complete deterministic rule-based fallback when no LLM key is configured.

const axios = require("axios");
const User = require("../models/User");
const RideRequest = require("../models/RideRequest");
const RideSession = require("../models/RideSession");
const PersonalRide = require("../models/PersonalRide");
const { metroStations } = require("../data/metroStations");
const { haversineKm, isValidCoord } = require("./clusteringService");
const { scorePassengerCompatibility } = require("./matchingService");
const { optimizePickupPoint } = require("./pickupOptimizationService");

function findMetroStationsTool({ query = "", lat = null, lng = null }) {
  const q = String(query || "").trim().toLowerCase();
  let matches = metroStations;
  if (q) {
    matches = metroStations.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.line.toLowerCase().includes(q) ||
        (s.exits || []).some((e) => e.toLowerCase().includes(q))
    );
  }
  if (isValidCoord(lat, lng)) {
    const base = matches.length ? matches : metroStations;
    return base
      .map((s) => ({
        ...s,
        distanceKm: Number(haversineKm(lat, lng, s.lat, s.lng).toFixed(2)),
      }))
      .sort((a, b) => a.distanceKm - b.distanceKm)
      .slice(0, 5);
  }
  return matches.slice(0, 5);
}

function getStationLineAndDirection(originStation, destStation) {
  const lineStations = metroStations.filter((s) => s.line === originStation.line);
  const origIdx = lineStations.findIndex((s) => s.name === originStation.name);
  const destIdx = lineStations.findIndex((s) => s.name === destStation.name);

  if (originStation.line === "Aqua Line") {
    if (origIdx !== -1 && destIdx !== -1) {
      const towards = destIdx >= origIdx ? "Ramwadi" : "Vanaz";
      const platform = destIdx >= origIdx ? "Platform 1 (towards Ramwadi)" : "Platform 2 (towards Vanaz)";
      return { towards, platform };
    }
    return { towards: "Civil Court", platform: "Aqua Line platform towards Civil Court" };
  }

  if (originStation.line === "Purple Line") {
    if (origIdx !== -1 && destIdx !== -1) {
      const towards = destIdx >= origIdx ? "Swargate" : "PCMC";
      const platform = destIdx >= origIdx ? "Platform 2 (towards Swargate)" : "Platform 1 (towards PCMC)";
      return { towards, platform };
    }
    return { towards: "Civil Court", platform: "Purple Line platform towards Civil Court" };
  }

  if (originStation.line === "Pink Line") {
    if (origIdx !== -1 && destIdx !== -1) {
      const towards = destIdx >= origIdx ? "Civil Court" : "Megapolis Circle (Hinjewadi)";
      const platform = destIdx >= origIdx ? "Platform 1 (towards Civil Court)" : "Platform 2 (towards Megapolis Circle Hinjewadi)";
      return { towards, platform };
    }
    return { towards: "Civil Court", platform: "Pink Line platform towards Civil Court" };
  }

  return { towards: destStation.name, platform: "Main concourse platform" };
}

function getMetroRouteAdviceTool(originQuery, destQuery) {
  const findBest = (text) => {
    const t = String(text || "").toLowerCase();
    return metroStations.find((s) => t.includes(s.name.toLowerCase()));
  };
  const originStation = findBest(originQuery);
  const destStation = findBest(destQuery);
  if (!originStation && !destStation) {
    return {
      found: false,
      note: "Mention Pune Metro stations such as Swargate, Vanaz, Civil Court, Shivajinagar, Kasarwadi, PCMC, or Ramwadi for exact line routing.",
    };
  }
  if (originStation && destStation) {
    const sameLine =
      originStation.line === destStation.line ||
      originStation.line.includes("Interchange") ||
      destStation.line.includes("Interchange");
    const distanceKm = Number(
      haversineKm(originStation.lat, originStation.lng, destStation.lat, destStation.lng).toFixed(2)
    );
    const boarding = getStationLineAndDirection(originStation, destStation);
    const secondLeg = !sameLine
      ? getStationLineAndDirection(
          { name: "Civil Court", line: destStation.line },
          destStation
        )
      : null;

    return {
      found: true,
      origin: originStation.name,
      originLine: originStation.line,
      boardingPlatform: boarding.platform,
      destination: destStation.name,
      destinationLine: destStation.line,
      interchangeRequired: !sameLine,
      interchangeStation: !sameLine ? "Civil Court (Interchange)" : null,
      secondLegPlatform: secondLeg ? secondLeg.platform : null,
      straightLineKm: distanceKm,
      estimatedMetroMinutes: Math.max(4, Math.round(distanceKm * 2.5 + (sameLine ? 2 : 6))),
      ticketBookingUrl: "https://www.punemetrorail.org/",
    };
  }
  const single = destStation || originStation;
  return {
    found: true,
    station: single.name,
    line: single.line,
    exits: single.exits,
    interchangeNote: "Purple Line and Aqua Line intersect at Civil Court Interchange",
    ticketBookingUrl: "https://www.punemetrorail.org/",
  };
}

function estimateSharedFareTool({ originLat, originLng, destLat, destLng, distanceKm, passengers = 2 }) {
  let km = Number(distanceKm);
  if (!Number.isFinite(km) && isValidCoord(originLat, originLng) && isValidCoord(destLat, destLng)) {
    km = haversineKm(originLat, originLng, destLat, destLng) * 1.25;
  }
  if (!Number.isFinite(km) || km <= 0) {
    return { available: false, reason: "Origin and destination coordinates or distance are needed for an accurate fare estimate." };
  }
  const roundedKm = Number(km.toFixed(2));
  const totalAutoFare = Math.max(30, Math.round(30 + roundedKm * 12));
  const splitCount = Math.max(1, Math.min(4, Number(passengers) || 2));
  const perPassenger = Math.ceil(totalAutoFare / splitCount);
  const personalAutoFare = Math.max(30, Math.round(25 + roundedKm * 14));
  return {
    available: true,
    distanceKm: roundedKm,
    passengers: splitCount,
    totalSharedAutoFare: totalAutoFare,
    perPassengerFare: perPassenger,
    personalAutoFare,
    savingsPerPerson: Math.max(0, personalAutoFare - perPassenger),
  };
}

async function getActiveRideStatusTool(userId) {
  const [activeRequest, activeSessions, activePersonal] = await Promise.all([
    RideRequest.findOne({
      user: userId,
      status: { $in: ["waiting", "inviting", "partially_matched", "matched", "driver_search", "driver_assigned", "ride_started"] },
    })
      .sort({ updatedAt: -1 })
      .lean(),
    RideSession.find({
      $or: [{ requesterUserId: userId }, { accepterUserId: userId }, { participants: userId }],
      status: { $nin: ["cancelled", "completed", "expired", "rejected"] },
    })
      .populate("participants", "name")
      .populate("driverAssignment.driverId", "name phone vehicleType vehicleNumber driverRating")
      .sort({ updatedAt: -1 })
      .limit(3)
      .lean(),
    PersonalRide.findOne({
      user: userId,
      status: { $in: ["pending", "accepted", "ride_started"] },
    })
      .populate("driver", "name phone")
      .sort({ updatedAt: -1 })
      .lean(),
  ]);

  return {
    activeSharedRequest: activeRequest
      ? {
          id: activeRequest._id,
          status: activeRequest.status,
          destination: activeRequest.destination?.destinationName || activeRequest.metroName || "Not set",
          departureTime: activeRequest.departureTime,
          womenOnly: Boolean(activeRequest.womenOnly),
          pendingInvitationsCount: (activeRequest.invitations || []).filter((i) => i.status === "pending").length,
        }
      : null,
    activeSessions: activeSessions.map((s) => ({
      sessionId: s._id,
      status: s.status,
      destinationName: s.destinationName || "Shared ride",
      participantNames: (s.participants || []).map((p) => p.name).filter(Boolean),
      pickupPoint: s.finalPickupPoint?.name ? s.finalPickupPoint : s.commonSpot || null,
      departureTime: s.finalDepartureTime || s.finalTime || s.departureTime,
      driverAssignment: s.driverAssignment || null,
    })),
    activePersonalRide: activePersonal
      ? {
          id: activePersonal._id,
          status: activePersonal.status,
          vehicleType: activePersonal.vehicleType,
          offeredPrice: activePersonal.offeredPrice,
          driverName: activePersonal.driver?.name || null,
        }
      : null,
  };
}

async function findCompatiblePassengersTool(userId, context = {}) {
  const myReq = await RideRequest.findOne({
    user: userId,
    status: { $in: ["waiting", "inviting", "partially_matched"] },
  })
    .populate("user", "gender")
    .sort({ updatedAt: -1 })
    .lean();

  const refLat = myReq?.sourceLat ?? context.lat;
  const refLng = myReq?.sourceLng ?? context.lng;
  if (!isValidCoord(refLat, refLng)) {
    return {
      found: 0,
      passengers: [],
      note: "No active pickup location found. Select your origin on Home or Shared Auto Booking first.",
    };
  }

  const candidateReqs = await RideRequest.find({
    user: { $ne: userId },
    status: { $in: ["waiting", "inviting"] },
    requestType: "shared_auto",
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
  })
    .populate("user", "name gender")
    .limit(25)
    .lean();

  const baseReq = myReq || {
    sourceLat: Number(refLat),
    sourceLng: Number(refLng),
    destination: {
      destinationName: context.destinationName || "",
      destinationLat: context.destLat || null,
      destinationLng: context.destLng || null,
    },
    departureTime: new Date(),
    womenOnly: Boolean(context.womenOnly),
    userGender: context.userGender || null,
  };

  const scored = candidateReqs
    .map((cand) => {
      const evalRes = scorePassengerCompatibility(
        { ...baseReq, userGender: baseReq.user?.gender || baseReq.userGender },
        { ...cand, userGender: cand.user?.gender }
      );
      return {
        requestId: cand._id,
        userId: cand.user?._id,
        name: cand.user?.name || "Commuter",
        destination: cand.destination?.destinationName || cand.metroName || "Shared destination",
        departureTime: cand.departureTime,
        womenOnly: Boolean(cand.womenOnly),
        ...evalRes,
      };
    })
    .filter((m) => m.compatible)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);

  return {
    found: scored.length,
    hasActiveRequest: Boolean(myReq),
    passengers: scored,
  };
}

async function getPickupAdviceTool(userId) {
  const session = await RideSession.findOne({
    $or: [{ requesterUserId: userId }, { accepterUserId: userId }, { participants: userId }],
    status: { $in: ["accepted", "chatting", "agreed", "both_confirmed", "driver_search", "driver_assigned"] },
  })
    .populate("participants", "name lastLocation")
    .sort({ updatedAt: -1 })
    .lean();

  if (!session) {
    return { available: false, reason: "You do not have an active shared ride session yet." };
  }

  if (session.finalPickupPoint?.lat) {
    return {
      available: true,
      finalized: true,
      pickup: session.finalPickupPoint,
      explanation: session.finalPickupPoint.explanation || "Finalized mutually by your ride group.",
    };
  }
  if (session.pickupRecommendation?.recommended) {
    return {
      available: true,
      finalized: false,
      ...session.pickupRecommendation,
    };
  }

  const pIds = (session.participants || []).map((p) => p._id || p);
  const reqs = await RideRequest.find({ user: { $in: pIds } }).sort({ updatedAt: -1 }).lean();
  const reqByUser = new Map();
  reqs.forEach((r) => {
    if (!reqByUser.has(String(r.user))) reqByUser.set(String(r.user), r);
  });

  const passengers = (session.participants || [])
    .map((p) => {
      const r = reqByUser.get(String(p._id));
      const coords = p.lastLocation?.coordinates;
      const lat = r?.sourceLat ?? (Array.isArray(coords) ? coords[1] : null);
      const lng = r?.sourceLng ?? (Array.isArray(coords) ? coords[0] : null);
      if (!isValidCoord(lat, lng)) return null;
      return { userId: p._id, name: p.name, lat, lng };
    })
    .filter(Boolean);

  if (passengers.length === 0) {
    return { available: false, reason: "Participant origin coordinates are not available yet." };
  }

  const rec = await optimizePickupPoint({
    passengers,
    destination: isValidCoord(session.destinationLat, session.destinationLng)
      ? { lat: session.destinationLat, lng: session.destinationLng }
      : null,
  });

  return { available: true, finalized: false, ...rec };
}

async function getWomenSafetyTool(userId) {
  const user = await User.findById(userId).select("name gender womenOnlyPreference safetyContacts").lean();
  const hour = new Date().getHours();
  const isNight = hour >= 20 || hour <= 6;
  return {
    womenOnlyPreference: Boolean(user?.womenOnlyPreference),
    safetyContactsCount: (user?.safetyContacts || []).length,
    isNightMode: isNight,
    guidance: [
      "Enable the 'Women-only' filter in Shared Auto Booking to match exclusively with verified female commuters.",
      "Only board rides after verifying the assigned driver details and 6-digit OTP.",
      "Use the Women Safety page (/women-safety) or Ride In Progress SOS button to alert MetroSetu Admin immediately.",
      isNight
        ? "Night safety advisory is active (8 PM–6 AM): prefer well-lit metro exits as your common pickup point and share trip details with trusted contacts."
        : "Prefer public metro station exits or main-road landmarks as your common pickup point.",
    ],
  };
}

function getLastMileRecommendationTool({ distanceKm, womenOnly }) {
  const d = Number(distanceKm);
  const hour = new Date().getHours();
  if (!Number.isFinite(d)) {
    return {
      options: [
        "Under 1 km (good weather, daytime): Walking is fastest and zero-cost.",
        "1–5 km: Shared Auto saves ~40–65% vs personal auto when co-passengers are going the same way.",
        "2–8 km along major corridors: PMPML City Bus is the lowest-cost transit option.",
        "Urgent / late-night / luggage: Personal Auto or Cab with OTP & SOS tracking.",
      ],
    };
  }
  if (d < 1 && hour < 20 && !womenOnly) {
    return {
      recommended: "Walking",
      reason: `At ${d.toFixed(2)} km during daytime, walking (~${Math.round(d * 14)} min) is zero-cost and avoids waiting.`,
    };
  }
  return {
    recommended: "Shared Auto",
    reason: `At ${d.toFixed(2)} km, Shared Auto splits the fare across co-passengers while dropping near your destination${womenOnly ? " with women-only matching enabled" : ""}.`,
  };
}

function answerFaqTool(message) {
  const m = message.toLowerCase();
  if (m.includes("concession") || m.includes("discount")) {
    return "Approved Concession users (Student, Corporate, or Less Privileged) receive a 25% discount on eligible rides once verified by Admin.";
  }
  if (m.includes("expire") || m.includes("timeout") || m.includes("5 min")) {
    return "Shared ride chat sessions automatically expire after 5 minutes of inactivity to keep matches fresh.";
  }
  if (m.includes("confirm") || m.includes("book")) {
    return "Bookings require mutual confirmation in Ride Chat (or accepting a final pickup/time proposal). I can check matches and estimates for you, while final confirmation happens inside the Shared Auto Booking / Ride Chat workflow.";
  }
  if (m.includes("otp")) {
    return "Once a driver accepts your confirmed ride, a 6-digit OTP is generated. Share it with the driver at pickup so the trip can begin securely.";
  }
  return "MetroSetu helps you reach or leave Pune Metro stations via Walking, PMPML Bus, Personal Auto/Cab, or Shared Auto with DBSCAN clustering, smart pickup points, and verified drivers.";
}

function detectIntents(message) {
  const m = String(message || "").toLowerCase();
  const intents = new Set();

  const mentionsAnyStation = metroStations.some((s) => m.includes(s.name.toLowerCase()));
  if (
    mentionsAnyStation ||
    /\b(station|metro|nearest|line|aqua|purple|pink|civil court|go to|reach)\b/.test(m)
  ) {
    intents.add("metro_station_or_route");
  }
  if (/\b(why|explain|score|recommend|compatible|compatibility)\b/.test(m)) {
    intents.add("explain_match");
  }
  if (/\b(join|someone|co-passenger|passenger|partner|rider|share|match|anyone)\b/.test(m)) {
    intents.add("find_passengers");
  }
  if (/\b(fare|cost|price|charge|how much|split|rupee|rs|₹)\b/.test(m)) {
    intents.add("fare_estimate");
  }
  if (/\b(pickup|meet|meeting|spot|exit|point|where)\b/.test(m)) {
    intents.add("pickup_assistance");
  }
  if (/\b(status|my ride|active|session|booking|booked)\b/.test(m)) {
    intents.add("active_status");
  }
  if (/\b(driver|auto|eta|assigned|arriving|vehicle)\b/.test(m)) {
    intents.add("driver_status");
  }
  if (/\b(women|safety|safe|sos|night|female|emergency|guard)\b/.test(m)) {
    intents.add("women_safety");
  }
  if (/\b(mode|walk|bus|pmpml|recommend|last mile|best way)\b/.test(m)) {
    intents.add("last_mile_mode");
  }
  if (/\b(concession|discount|otp|expire|timeout|how does|help|faq)\b/.test(m)) {
    intents.add("faq");
  }
  if (/\b(confirm|book it|book my ride|finalize)\b/.test(m)) {
    intents.add("booking_guard");
  }

  // Handle "I am at X and want to go to Y"
  if (/\b(at|from)\b.+\b(to|going to|want to go)\b/.test(m)) {
    intents.add("trip_intent");
  }

  if (intents.size === 0) intents.add("general");
  return intents;
}

function extractTripLocations(message) {
  const m = String(message || "");
  const match = m.match(/(?:at|from)\s+([a-zA-Z0-9\s]+?)\s+(?:and\s+)?(?:want\s+to\s+go\s+to|going\s+to|to)\s+([a-zA-Z0-9\s.,-]+)/i);
  if (!match) return { originText: null, destText: null };
  return {
    originText: match[1].trim(),
    destText: match[2].replace(/[.?!]+$/, "").trim(),
  };
}

function buildRuleBasedReply({ message, intents, toolResults, user }) {
  const parts = [];
  const { originText, destText } = extractTripLocations(message);

  if (intents.has("booking_guard")) {
    parts.push(
      "I cannot confirm or finalize a ride booking directly from chat. Please use the Shared Auto Booking page and confirm mutually inside Ride Chat so all participants agree on pickup and departure time."
    );
  }

  if (intents.has("trip_intent") && (originText || destText)) {
    parts.push(
      `For your trip${originText ? ` from **${originText}**` : ""}${destText ? ` to **${destText}**` : ""}, I can check compatible commuters, estimate shared auto fare, and recommend a common pickup point.`
    );
  }

  if (toolResults.metroRoute?.found) {
    const r = toolResults.metroRoute;
    if (r.origin && r.destination && r.origin !== r.destination) {
      parts.push(
        [
          `Metro Route: ${r.origin} (${r.originLine}) to ${r.destination} (${r.destinationLine})`,
          `- Board: ${r.boardingPlatform}`,
          r.interchangeRequired
            ? `- Change at: ${r.interchangeStation} to ${r.secondLegPlatform}`
            : "- Interchange: Direct train, no change required",
          `- Estimated travel time: ${r.estimatedMetroMinutes} min`,
          `- Book ticket: ${r.ticketBookingUrl}`,
        ].join("\n")
      );
    } else if (r.station || r.origin) {
      const stationName = r.station || r.origin;
      const lineName = r.line || r.originLine;
      const exits = r.exits ? r.exits.join(", ") : "Main Gate";
      parts.push(
        [
          `Station: ${stationName} (${lineName})`,
          `- Exits: ${exits}`,
          `- Interchange: ${r.interchangeNote || "Purple Line and Aqua Line intersect at Civil Court Interchange"}`,
          `- Book ticket: ${r.ticketBookingUrl || "https://www.punemetrorail.org/"}`,
        ].join("\n")
      );
    }
  }

  if (intents.has("explain_match")) {
    const topMatch = toolResults.compatiblePassengers?.passengers?.[0];
    if (topMatch) {
      parts.push(
        `Top match explanation for **${topMatch.name}**: ${topMatch.explanation}`
      );
    } else {
      parts.push(
        "Passenger recommendations are ranked out of 100 using pickup proximity (35%), destination/route overlap (35%), departure time alignment (20%), and safety preferences like women-only mode (10%). There are currently no live candidate requests in your database to score."
      );
    }
  }

  if (intents.has("find_passengers") && !intents.has("explain_match")) {
    const cp = toolResults.compatiblePassengers;
    if (cp && cp.found > 0) {
      const summary = cp.passengers
        .slice(0, 3)
        .map((p) => `**${p.name}** (${p.pickupDistanceKm} km away, ${p.score}/100 match, → ${p.destination})`)
        .join("; ");
      parts.push(
        `I found **${cp.found}** compatible commuter${cp.found > 1 ? "s" : ""} nearby: ${summary}. Open Shared Auto Booking to send an invitation or accept their request.`
      );
    } else if (cp) {
      parts.push(
        cp.hasActiveRequest
          ? "There are currently no compatible waiting commuters within 2 km matching your direction and preferences. Your request remains discoverable while active."
          : cp.note || "No live compatible commuters found right now. Post a ride request in Shared Auto Booking to broadcast to nearby riders."
      );
    }
  }

  if (intents.has("pickup_assistance")) {
    const pa = toolResults.pickupAdvice;
    if (pa?.available) {
      const spot = pa.finalized ? pa.pickup : pa.recommended;
      parts.push(
        `${pa.finalized ? "Finalized pickup point" : "Recommended common pickup"}: **${spot.name}** (${spot.address || `${spot.lat}, ${spot.lng}`}). ${pa.explanation || ""}`
      );
    } else {
      parts.push(
        `${pa?.reason || "No active session found."} Once two or more commuters join a ride session, MetroSetu computes the geometric median (Weiszfeld algorithm) and evaluates road accessibility and walking distances for every passenger.`
      );
    }
  }

  if (intents.has("active_status") || intents.has("driver_status")) {
    const st = toolResults.rideStatus;
    if (st?.activeSessions?.length) {
      const s = st.activeSessions[0];
      const da = s.driverAssignment;
      if (da?.status === "assigned") {
        parts.push(
          `Active shared ride (${s.status}): Driver **${da.driverName}** (${da.vehicleType} ${da.vehicleNumber || ""}) is assigned${
            da.etaMinutes ? `, ETA ~${da.etaMinutes} min` : ""
          }.${da.otp ? ` Pickup OTP: **${da.otp}**.` : ""}`
        );
      } else if (da?.status === "pending_offer") {
        parts.push(
          `Active shared ride (${s.status}): Searching and awaiting driver confirmation (${da.explanation || "nearby driver contacted"}).`
        );
      } else {
        parts.push(
          `Active shared ride session **${s.sessionId}** is in status **${s.status}** for **${s.destinationName}** with ${s.participantNames.join(", ") || "your group"}. No driver has been assigned yet.`
        );
      }
    } else if (st?.activeSharedRequest) {
      parts.push(
        `Your shared auto request to **${st.activeSharedRequest.destination}** is currently **${st.activeSharedRequest.status}** (${st.activeSharedRequest.pendingInvitationsCount} pending invitations).`
      );
    } else if (st?.activePersonalRide) {
      parts.push(
        `Your personal ${st.activePersonalRide.vehicleType} ride is **${st.activePersonalRide.status}** (₹${st.activePersonalRide.offeredPrice})${
          st.activePersonalRide.driverName ? ` with driver **${st.activePersonalRide.driverName}**` : ""
        }.`
      );
    } else {
      parts.push("You have no active shared or personal ride right now.");
    }
  }

  if (intents.has("fare_estimate")) {
    const fe = toolResults.fareEstimate;
    if (fe?.available) {
      parts.push(
        `Estimated shared auto fare for ${fe.distanceKm} km: **₹${fe.totalSharedAutoFare} total** (~**₹${fe.perPassengerFare}/person** split ${fe.passengers} ways, saving ~₹${fe.savingsPerPerson} vs personal auto).`
      );
    } else {
      parts.push(fe?.reason || "Set your origin and destination to calculate an exact fare split.");
    }
  }

  if (intents.has("last_mile_mode")) {
    const lm = toolResults.lastMileMode;
    if (lm?.recommended) {
      parts.push(`Recommended last-mile mode: **${lm.recommended}** — ${lm.reason}`);
    } else if (lm?.options) {
      parts.push(`Last-mile options: ${lm.options.join(" | ")}`);
    }
  }

  if (intents.has("women_safety")) {
    const ws = toolResults.womenSafety;
    parts.push(`Women safety guidance: ${ws.guidance.join(" ")}`);
  }

  if (intents.has("faq")) {
    parts.push(answerFaqTool(message));
  }

  if (parts.length === 0) {
    parts.push(
      `Hi ${user?.name?.split(" ")[0] || "there"}! I'm MetroSathi AI. Ask me about Pune Metro stations & routes, compatible shared-auto passengers, match score explanations, common pickup points, fare estimates, live ride/driver status, or women safety.`
    );
  }

  return parts.join("\n\n");
}

async function synthesizeWithLlmIfConfigured({ message, toolResults, ruleBasedReply, user }) {
  const geminiKey = process.env.GEMINI_API_KEY;
  const openaiKey = process.env.OPENAI_API_KEY;
  const systemPrompt = [
    "You are MetroSathi AI, the assistant for MetroSetu Pune Metro mobility.",
    "STRICT RULES:",
    "1. Use ONLY the verified database and tool facts provided below. Never invent stations, platforms, fares, or statuses.",
    "2. Strictly avoid emojis and unnecessary punctuation.",
    "3. Keep replies concise, factual, and direct.",
    `Authenticated user: ${user?.name || "Commuter"}`,
    `Verified tool facts (JSON): ${JSON.stringify(toolResults)}`,
  ].join("\n");

  if (geminiKey) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${geminiKey}`;
      const { data } = await axios.post(
        url,
        {
          contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\nUser message: ${message}` }] }],
          generationConfig: { temperature: 0.05, maxOutputTokens: 350 },
        },
        { timeout: 6000 }
      );
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (text) return { reply: text, provider: "gemini" };
    } catch {
      // Fallback safely
    }
  }

  if (openaiKey) {
    try {
      const { data } = await axios.post(
        "https://api.openai.com/v1/chat/completions",
        {
          model: process.env.OPENAI_MODEL || "gpt-4o-mini",
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: message },
          ],
          temperature: 0.05,
          max_tokens: 350,
        },
        {
          headers: { Authorization: `Bearer ${openaiKey}` },
          timeout: 6000,
        }
      );
      const text = data?.choices?.[0]?.message?.content?.trim();
      if (text) return { reply: text, provider: "openai" };
    } catch {
      // Fallback safely
    }
  }

  return { reply: ruleBasedReply, provider: "rule_based_fallback" };
}

async function handleAssistantQuery({ userId, message, context = {} }) {
  if (!userId) throw new Error("Authenticated user is required");
  const cleanMsg = String(message || "").trim();
  if (!cleanMsg) throw new Error("Message is required");

  const user = await User.findById(userId).select("name gender womenOnlyPreference").lean();
  if (!user) throw new Error("User not found");

  const intents = detectIntents(cleanMsg);
  const { originText, destText } = extractTripLocations(cleanMsg);
  const toolResults = {};
  const toolsUsed = [];

  if (intents.has("metro_station_or_route") || intents.has("trip_intent")) {
    toolResults.metroStations = findMetroStationsTool({
      query: originText || destText || cleanMsg,
      lat: context.lat,
      lng: context.lng,
    });
    toolResults.metroRoute = getMetroRouteAdviceTool(
      originText || context.destinationName || cleanMsg,
      destText || cleanMsg
    );
    toolsUsed.push("findMetroStations", "getMetroRouteAdvice");
  }

  if (intents.has("find_passengers") || intents.has("explain_match") || intents.has("trip_intent")) {
    toolResults.compatiblePassengers = await findCompatiblePassengersTool(userId, {
      ...context,
      destinationName: destText || context.destinationName,
      userGender: user.gender,
    });
    toolsUsed.push("findCompatiblePassengers");
  }

  if (intents.has("pickup_assistance") || intents.has("trip_intent")) {
    toolResults.pickupAdvice = await getPickupAdviceTool(userId);
    toolsUsed.push("getPickupRecommendation");
  }

  if (intents.has("active_status") || intents.has("driver_status")) {
    toolResults.rideStatus = await getActiveRideStatusTool(userId);
    toolsUsed.push("getActiveRideStatus");
  }

  if (intents.has("fare_estimate") || intents.has("trip_intent")) {
    toolResults.fareEstimate = estimateSharedFareTool({
      originLat: context.lat,
      originLng: context.lng,
      destLat: context.destLat,
      destLng: context.destLng,
      distanceKm: context.distanceKm,
      passengers: context.passengers || 2,
    });
    toolsUsed.push("estimateSharedFare");
  }

  if (intents.has("last_mile_mode")) {
    toolResults.lastMileMode = getLastMileRecommendationTool({
      distanceKm: context.distanceKm,
      womenOnly: context.womenOnly ?? user.womenOnlyPreference,
    });
    toolsUsed.push("getLastMileRecommendation");
  }

  if (intents.has("women_safety")) {
    toolResults.womenSafety = await getWomenSafetyTool(userId);
    toolsUsed.push("getWomenSafetyGuidance");
  }

  const ruleBasedReply = buildRuleBasedReply({ message: cleanMsg, intents, toolResults, user });
  const { reply, provider } = await synthesizeWithLlmIfConfigured({
    message: cleanMsg,
    toolResults,
    ruleBasedReply,
    user,
  });

  return {
    reply,
    provider,
    intents: [...intents],
    toolsUsed,
    data: toolResults,
  };
}

module.exports = {
  findMetroStationsTool,
  getMetroRouteAdviceTool,
  estimateSharedFareTool,
  getActiveRideStatusTool,
  findCompatiblePassengersTool,
  getPickupAdviceTool,
  getWomenSafetyTool,
  getLastMileRecommendationTool,
  answerFaqTool,
  detectIntents,
  handleAssistantQuery,
};
