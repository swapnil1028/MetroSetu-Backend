// controllers/sharedRide.controller.js

const mongoose = require("mongoose");
const RideRequest = require("../models/RideRequest");
const RideSession = require("../models/RideSession");
const User = require("../models/User");
const axios = require("axios");
const { v4: uuidv4 } = require("uuid");
const {
  isValidCoord,
  haversineKm,
  computeCentroid,
  runDBSCAN,
} = require("../services/clusteringService");
const {
  scorePassengerCompatibility,
  getDestinationCoords,
} = require("../services/matchingService");
const {
  scoreDriverForGroup,
  assignDriversToGroups,
  dispatchNextDriverOffer,
} = require("../services/driverMatchingService");

const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY;
const MATCH_RADIUS_METERS = 2000; // 2 KM
const PRESENCE_MAX_AGE_MS = 45 * 60 * 1000;
const REQUEST_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes so two-user testing & discovery are reliable

function haversineDistance(lat1, lng1, lat2, lng2) {
  return haversineKm(lat1, lng1, lat2, lng2);
}

function publicUser(user) {
  if (!user) return { _id: null, name: "Rider", avatar: null };
  return {
    _id: user._id,
    name: user.name || "Rider",
    avatar: user.avatar || null,
    gender: user.gender || null,
  };
}

function emitToUser(io, userId, event, payload) {
  if (!io || !userId) return;
  io.to(`user:${userId}`).emit(event, payload);
}

function emitToSession(io, sessionId, event, payload) {
  if (!io || !sessionId) return;
  io.to(`ride:${sessionId}`).emit(event, payload);
}

function estimateFare(distanceKm, passengers = 2) {
  const total = Math.max(30, Math.round(30 + Number(distanceKm || 0) * 12));
  const split = Math.max(1, Number(passengers) || 2);
  return { total, perPerson: Math.ceil(total / split) };
}

async function getNearestCommonSpot(centroidLat, centroidLng) {
  try {
    if (!GOOGLE_MAPS_API_KEY) {
      return {
        lat: centroidLat,
        lng: centroidLng,
        name: "Common pickup point",
        address: `${centroidLat.toFixed(5)}, ${centroidLng.toFixed(5)}`,
      };
    }
    const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${centroidLat},${centroidLng}&key=${GOOGLE_MAPS_API_KEY}`;
    const response = await axios.get(url, { timeout: 3500 });
    const results = response.data.results;
    if (results && results.length > 0) {
      const best = results[0];
      return {
        lat: best.geometry.location.lat,
        lng: best.geometry.location.lng,
        name: best.address_components?.[0]?.long_name || "Common pickup point",
        address: best.formatted_address,
      };
    }
  } catch (err) {
    console.error("Geocode error:", err.message);
  }

  return {
    lat: centroidLat,
    lng: centroidLng,
    name: "Common pickup point",
    address: `${centroidLat.toFixed(5)}, ${centroidLng.toFixed(5)}`,
  };
}

async function usersBusyInSharedRide(userIds) {
  const ids = userIds.map((id) => String(id));
  const [sessions, requests] = await Promise.all([
    RideSession.find({
      status: { $in: ["accepted", "chatting", "agreed", "both_confirmed", "driver_search", "driver_assigned", "ride_started"] },
      $or: [
        { participants: { $in: userIds } },
        { requesterUserId: { $in: userIds } },
        { accepterUserId: { $in: userIds } },
      ],
    }).select("participants requesterUserId accepterUserId"),
    RideRequest.find({
      user: { $in: userIds },
      status: { $in: ["partially_matched", "matched", "driver_search", "driver_assigned", "ride_started"] },
    }).select("user"),
  ]);
  const busy = new Set();
  sessions.forEach((s) => {
    (s.participants || []).forEach((p) => busy.add(String(p)));
    if (s.requesterUserId) busy.add(String(s.requesterUserId));
    if (s.accepterUserId) busy.add(String(s.accepterUserId));
  });
  requests.forEach((r) => busy.add(String(r.user)));
  return new Set(ids.filter((id) => busy.has(id)));
}

async function findEligibleNearbyUsers(rideRequest) {
  const requesterId = String(rideRequest.user._id || rideRequest.user);
  const alreadyInvited = new Set((rideRequest.invitedUsers || []).map(String));
  const rejected = new Set((rideRequest.rejectedUsers || []).map(String));
  const pendingOrDone = new Set(
    (rideRequest.invitations || [])
      .filter((inv) => ["pending", "accepted", "rejected"].includes(inv.status))
      .map((inv) => String(inv.recipient))
  );

  const geo = {
    $nearSphere: {
      $geometry: {
        type: "Point",
        coordinates: [rideRequest.sourceLng, rideRequest.sourceLat],
      },
      $maxDistance: MATCH_RADIUS_METERS,
    },
  };

  const presenceCutoff = new Date(Date.now() - PRESENCE_MAX_AGE_MS);

  const [nearbyUsers, nearbyRequests] = await Promise.all([
    User.find({
      _id: { $ne: rideRequest.user._id || rideRequest.user },
      lastLocationUpdatedAt: { $gte: presenceCutoff },
      lastLocation: geo,
    })
      .select("name avatar gender lastLocation lastLocationUpdatedAt driverAvailability")
      .catch(() =>
        User.find({
          _id: { $ne: rideRequest.user._id || rideRequest.user },
          lastLocationUpdatedAt: { $gte: presenceCutoff },
        }).select("name avatar gender lastLocation lastLocationUpdatedAt driverAvailability")
      ),
    RideRequest.find({
      _id: { $ne: rideRequest._id },
      user: { $ne: rideRequest.user._id || rideRequest.user },
      status: { $in: ["waiting", "inviting"] },
      requestType: "shared_auto",
      sourceLocation: geo,
    })
      .populate("user", "name avatar gender lastLocation")
      .catch(() =>
        RideRequest.find({
          _id: { $ne: rideRequest._id },
          user: { $ne: rideRequest.user._id || rideRequest.user },
          status: { $in: ["waiting", "inviting"] },
          requestType: "shared_auto",
        }).populate("user", "name avatar gender lastLocation")
      ),
  ]);

  const byId = new Map();
  for (const user of nearbyUsers) {
    const coords = user.lastLocation?.coordinates;
    if (!coords || (coords[0] === 0 && coords[1] === 0)) continue;
    byId.set(String(user._id), {
      user,
      sourceLat: coords[1],
      sourceLng: coords[0],
      otherRequest: null,
    });
  }
  for (const other of nearbyRequests) {
    if (!other.user) continue;
    byId.set(String(other.user._id), {
      user: other.user,
      sourceLat: other.sourceLat,
      sourceLng: other.sourceLng,
      otherRequest: other,
    });
  }

  const candidateIds = [...byId.keys()].filter((id) => id !== requesterId);
  const busy = await usersBusyInSharedRide(candidateIds);
  const destName = (rideRequest.destination?.destinationName || rideRequest.metroName || "").trim().toLowerCase();

  return [...byId.values()]
    .filter((match) => {
      const uid = String(match.user._id);
      if (uid === requesterId) return false;
      if (alreadyInvited.has(uid) && pendingOrDone.has(uid)) return false;
      if (rejected.has(uid)) return false;
      if (pendingOrDone.has(uid)) return false;
      if (busy.has(uid)) return false;
      if (match.user.driverAvailability === "on_ride") return false;
      if (rideRequest.womenOnly && match.user?.gender !== "Female") return false;

      const km = haversineDistance(rideRequest.sourceLat, rideRequest.sourceLng, match.sourceLat, match.sourceLng);
      if (km > 2.001) return false;

      if (match.otherRequest) {
        if (match.otherRequest.rejectedUsers?.map(String).includes(requesterId)) return false;
        if (match.otherRequest.womenOnly && (rideRequest.user?.gender || rideRequest.userDoc?.gender) !== "Female") {
          return false;
        }
        const compat = scorePassengerCompatibility(
          { ...rideRequest.toObject?.() || rideRequest, userGender: rideRequest.user?.gender },
          { ...match.otherRequest.toObject?.() || match.otherRequest, userGender: match.user?.gender }
        );
        if (!compat.compatible) {
          if (destName) {
            const otherDest = (match.otherRequest.destination?.destinationName || match.otherRequest.metroName || "")
              .trim()
              .toLowerCase();
            if (!otherDest || otherDest !== destName) return false;
          } else {
            return false;
          }
        }
        match.compatibility = compat;
      }
      match.distanceKm = Number(km.toFixed(2));
      return true;
    });
}

async function persistAndNotifyInvitations(rideRequest, matches, io) {
  const now = new Date();
  const newInvites = [];
  for (const match of matches) {
    const recipientId = match.user._id;
    rideRequest.invitations.push({
      recipient: recipientId,
      status: "pending",
      approximateDistanceKm: match.distanceKm,
      invitedAt: now,
    });
    rideRequest.invitedUsers = Array.from(new Set([...(rideRequest.invitedUsers || []).map(String), String(recipientId)]));
    newInvites.push(match);
  }
  await rideRequest.save();

  const destination = rideRequest.destination?.destinationName || rideRequest.metroName || "your destination";
  const requesterUser = rideRequest.user || {};
  const requesterName = requesterUser.name || "A nearby user";

  for (const match of newInvites) {
    const invitation = rideRequest.invitations.find(
      (inv) => String(inv.recipient) === String(match.user._id) && inv.status === "pending"
    );
    const payload = {
      requestId: rideRequest._id,
      invitationId: invitation?._id,
      requester: {
        id: requesterUser._id || rideRequest.user,
        name: requesterName,
        avatar: requesterUser.avatar || null,
      },
      requesterName,
      destination,
      approximateDistance: match.distanceKm,
      departureTime: rideRequest.departureTime,
      compatibility: match.compatibility || null,
    };
    emitToUser(io, match.user._id, "shared_auto:request", payload);
    emitToUser(io, match.user._id, "shared_ride:invitation", payload);
  }

  return newInvites.length;
}

async function getOrCreateGroupSession(rideRequest, accepterUserId) {
  const requesterId = rideRequest.user._id || rideRequest.user;
  if (rideRequest.sessionId) {
    const existing = await RideSession.findByIdAndUpdate(
      rideRequest.sessionId,
      { $addToSet: { participants: accepterUserId } },
      { new: true }
    );
    if (existing && ["accepted", "chatting", "agreed"].includes(existing.status)) {
      return existing;
    }
  }

  const destCoords = getDestinationCoords(rideRequest);
  const accepter = await User.findById(accepterUserId).select("lastLocation").lean();
  const acCoords = accepter?.lastLocation?.coordinates;
  const pts = [{ lat: rideRequest.sourceLat, lng: rideRequest.sourceLng }];
  if (Array.isArray(acCoords) && isValidCoord(acCoords[1], acCoords[0])) {
    pts.push({ lat: acCoords[1], lng: acCoords[0] });
  }
  const centroid = computeCentroid(pts);
  const initialSpot = await getNearestCommonSpot(centroid.lat, centroid.lng);

  try {
    const session = await RideSession.create({
      requesterRequestId: rideRequest._id,
      requesterUserId: requesterId,
      accepterUserId,
      participants: [requesterId, accepterUserId],
      status: "accepted",
      departureTime: rideRequest.departureTime,
      destinationName: rideRequest.destination?.destinationName || rideRequest.metroName || "",
      destinationLat: destCoords?.lat ?? null,
      destinationLng: destCoords?.lng ?? null,
      maxPassengers: rideRequest.maxPassengers || 3,
      estimatedFare: rideRequest.estimatedFare || null,
      commonSpot: initialSpot,
      groupId: rideRequest.matchedGroupId || uuidv4(),
    });
    const claimed = await RideRequest.findOneAndUpdate(
      { _id: rideRequest._id, $or: [{ sessionId: null }, { sessionId: { $exists: false } }] },
      { $set: { sessionId: session._id, matchedGroupId: session.groupId } },
      { new: true }
    );
    if (claimed && String(claimed.sessionId) === String(session._id)) {
      return session;
    }
    await RideSession.deleteOne({ _id: session._id });
    const winner = await RideRequest.findById(rideRequest._id).select("sessionId");
    if (winner?.sessionId) {
      return RideSession.findByIdAndUpdate(
        winner.sessionId,
        { $addToSet: { participants: accepterUserId } },
        { new: true }
      );
    }
    return session;
  } catch (err) {
    const fallback = await RideSession.findOneAndUpdate(
      {
        requesterRequestId: rideRequest._id,
        status: { $in: ["accepted", "chatting", "agreed"] },
      },
      { $addToSet: { participants: accepterUserId } },
      { new: true }
    );
    if (fallback) return fallback;
    throw err;
  }
}

exports.createRideRequest = async (req, res) => {
  try {
    const {
      sourceLat,
      sourceLng,
      sourceAddress,
      destinationName,
      destinationLat,
      destinationLng,
      destinationAddress,
      metroName,
      metroLat,
      metroLng,
      departureTime,
      requestType = "shared_auto",
      maxPassengers = 3,
      womenOnly = false,
      askOthers = true,
    } = req.body;

    if (!isValidCoord(sourceLat, sourceLng) || !departureTime) {
      return res.status(400).json({ error: "Valid sourceLat, sourceLng, and departureTime are required" });
    }

    const rawDestLat = destinationLat ?? metroLat ?? null;
    const rawDestLng = destinationLng ?? metroLng ?? null;
    if ((rawDestLat != null || rawDestLng != null) && !isValidCoord(rawDestLat, rawDestLng)) {
      return res.status(400).json({ error: "destinationLat and destinationLng must be valid coordinates" });
    }

    const depDate = new Date(departureTime);
    if (Number.isNaN(depDate.getTime())) {
      return res.status(400).json({ error: "Invalid departureTime" });
    }

    const user = await User.findById(req.user.id).select("name avatar gender");
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const destName = (destinationName || metroName || "").trim();
    const destLat = rawDestLat != null ? Number(rawDestLat) : null;
    const destLng = rawDestLng != null ? Number(rawDestLng) : null;
    const distKm =
      destLat != null && destLng != null
        ? haversineDistance(Number(sourceLat), Number(sourceLng), destLat, destLng)
        : 3;
    const fare = estimateFare(distKm, 2);

    const requestData = {
      user: req.user.id,
      sourceLat: Number(sourceLat),
      sourceLng: Number(sourceLng),
      sourceAddress: sourceAddress || "",
      sourceLocation: {
        type: "Point",
        coordinates: [Number(sourceLng), Number(sourceLat)],
      },
      destination: {
        destinationName: destName,
        destinationLat: destLat,
        destinationLng: destLng,
        destinationAddress: destinationAddress || destName || "",
        metroName: destName,
      },
      metroName: destName,
      metroLat: destLat,
      metroLng: destLng,
      departureTime: depDate,
      requestType,
      status: "inviting",
      maxPassengers: Math.max(1, Math.min(4, Number(maxPassengers) || 3)),
      currentPassengers: 1,
      womenOnly: Boolean(womenOnly),
      invitationStatus: "inviting",
      expiresAt: new Date(Date.now() + REQUEST_EXPIRY_MS),
      estimatedFare: fare.total,
    };

    await User.updateOne(
      { _id: req.user.id },
      {
        $set: {
          lastLocation: { type: "Point", coordinates: [Number(sourceLng), Number(sourceLat)] },
          lastLocationUpdatedAt: new Date(),
        },
      }
    );

    let rideRequest = await RideRequest.findOne({
      user: req.user.id,
      status: { $in: ["waiting", "inviting"] },
      requestType: "shared_auto",
    });

    if (rideRequest) {
      Object.assign(rideRequest, requestData);
      await rideRequest.save();
    } else {
      rideRequest = await RideRequest.create(requestData);
    }

    await rideRequest.populate("user", "name avatar gender");

    const io = req.app.get("io");
    let invitedCount = 0;
    if (askOthers !== false) {
      const matches = await findEligibleNearbyUsers(rideRequest);
      invitedCount = await persistAndNotifyInvitations(rideRequest, matches, io);
    }

    if (io) {
      io.emit("ride:new_request", { rideRequest: rideRequest.toObject() });
    }

    res.status(201).json({
      message: invitedCount ? "Looking for people near you..." : "Ride request saved. No eligible nearby users yet.",
      rideRequest: {
        _id: rideRequest._id,
        status: rideRequest.status,
        sourceLat: rideRequest.sourceLat,
        sourceLng: rideRequest.sourceLng,
        destination: rideRequest.destination,
        metroName: rideRequest.metroName,
        metroLat: rideRequest.metroLat,
        metroLng: rideRequest.metroLng,
        departureTime: rideRequest.departureTime,
        expiresAt: rideRequest.expiresAt,
        estimatedFare: rideRequest.estimatedFare,
        maxPassengers: rideRequest.maxPassengers,
        womenOnly: rideRequest.womenOnly,
      },
      invitedCount,
      matchRadiusMeters: MATCH_RADIUS_METERS,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

exports.sendRideInvitation = async (req, res) => {
  try {
    const { rideRequestId, targetUserId, sourceLat, sourceLng, departureTime } = req.body;
    const io = req.app.get("io");

    let rideRequest = await RideRequest.findOne({
      _id: rideRequestId,
      user: req.user.id,
      status: { $in: ["waiting", "inviting", "partially_matched"] },
      requestType: "shared_auto",
    }).populate("user", "name avatar gender");

    if (!rideRequest) {
      rideRequest = await RideRequest.findOne({
        user: req.user.id,
        status: { $in: ["waiting", "inviting", "partially_matched"] },
        requestType: "shared_auto",
      })
        .sort({ createdAt: -1 })
        .populate("user", "name avatar gender");
    }

    if (!rideRequest) {
      return res.status(404).json({ error: "No shared auto request found" });
    }

    if (isValidCoord(sourceLat, sourceLng)) {
      rideRequest.sourceLat = Number(sourceLat);
      rideRequest.sourceLng = Number(sourceLng);
      rideRequest.sourceLocation = { type: "Point", coordinates: [Number(sourceLng), Number(sourceLat)] };
    }
    if (departureTime) {
      rideRequest.departureTime = new Date(departureTime);
    }
    rideRequest.status = rideRequest.status === "partially_matched" ? "partially_matched" : "inviting";
    rideRequest.invitationStatus = "inviting";
    if (!rideRequest.expiresAt || rideRequest.expiresAt < new Date()) {
      rideRequest.expiresAt = new Date(Date.now() + REQUEST_EXPIRY_MS);
    }
    await rideRequest.save();

    let nearbyMatches = await findEligibleNearbyUsers(rideRequest);
    if (targetUserId) {
      nearbyMatches = nearbyMatches.filter((m) => String(m.user._id) === String(targetUserId));
      // Allow direct invitation even if target user just updated or lacks recent presence timestamp
      if (nearbyMatches.length === 0) {
        const targetReq = await RideRequest.findOne({
          user: targetUserId,
          status: { $in: ["waiting", "inviting"] },
        }).populate("user", "name avatar gender");
        if (targetReq && targetReq.user) {
          const km = haversineDistance(
            rideRequest.sourceLat,
            rideRequest.sourceLng,
            targetReq.sourceLat,
            targetReq.sourceLng
          );
          nearbyMatches = [
            {
              user: targetReq.user,
              sourceLat: targetReq.sourceLat,
              sourceLng: targetReq.sourceLng,
              otherRequest: targetReq,
              distanceKm: Number(km.toFixed(2)),
            },
          ];
        }
      }
    }

    const invitedCount = await persistAndNotifyInvitations(rideRequest, nearbyMatches, io);

    res.json({
      message: invitedCount > 0 ? "Invitations sent to nearby riders." : "Searching for nearby riders...",
      totalMatches: invitedCount,
      invitedCount,
      matchRadiusMeters: MATCH_RADIUS_METERS,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

exports.getPendingInvitations = async (req, res) => {
  try {
    const userId = req.user.id;
    const requests = await RideRequest.find({
      status: { $in: ["waiting", "inviting", "partially_matched"] },
      invitations: {
        $elemMatch: { recipient: userId, status: "pending" },
      },
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    })
      .populate("user", "name avatar")
      .sort({ createdAt: -1 })
      .lean();

    const invitations = [];
    for (const r of requests) {
      const inv = (r.invitations || []).find(
        (i) => String(i.recipient) === String(userId) && i.status === "pending"
      );
      if (!inv) continue;
      invitations.push({
        _id: inv._id,
        invitationId: inv._id,
        requestId: r._id,
        requesterName: r.user?.name || "A nearby rider",
        destination: r.destination?.destinationName || r.metroName || "",
        approximateDistance: inv.approximateDistanceKm,
        departureTime: r.departureTime,
        createdAt: inv.invitedAt || r.createdAt,
      });
    }

    res.json({ count: invitations.length, invitations });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

exports.acceptSharedInvitation = async (req, res) => {
  try {
    const invitationOrRequestId = req.params.id || req.body.invitationId || req.body.requestId;
    if (!invitationOrRequestId) {
      return res.status(400).json({ error: "requestId is required" });
    }
    if (!mongoose.Types.ObjectId.isValid(invitationOrRequestId)) {
      return res.status(400).json({ error: "Invalid invitation id" });
    }

    const currentUserId = req.user.id;

    let updated = await RideRequest.findOneAndUpdate(
      {
        status: { $in: ["waiting", "inviting", "partially_matched"] },
        user: { $ne: currentUserId },
        $expr: { $lt: ["$currentPassengers", "$maxPassengers"] },
        invitations: { $elemMatch: { recipient: currentUserId, status: "pending" } },
        $or: [{ _id: invitationOrRequestId }, { "invitations._id": invitationOrRequestId }],
      },
      {
        $inc: { currentPassengers: 1 },
        $addToSet: { acceptedUsers: currentUserId, matchedUsers: currentUserId },
        $set: {
          status: "partially_matched",
          invitationStatus: "accepted",
          "invitations.$[inv].status": "accepted",
          "invitations.$[inv].respondedAt": new Date(),
        },
      },
      {
        new: true,
        arrayFilters: [{ "inv.recipient": new mongoose.Types.ObjectId(currentUserId), "inv.status": "pending" }],
      }
    ).populate("user", "name avatar");

    // Also allow accepting directly from the live nearby rider card even if no formal invite subdoc existed yet
    if (!updated) {
      updated = await RideRequest.findOneAndUpdate(
        {
          _id: invitationOrRequestId,
          status: { $in: ["waiting", "inviting", "partially_matched"] },
          user: { $ne: currentUserId },
          $expr: { $lt: ["$currentPassengers", "$maxPassengers"] },
        },
        {
          $inc: { currentPassengers: 1 },
          $addToSet: { acceptedUsers: currentUserId, matchedUsers: currentUserId },
          $set: {
            status: "partially_matched",
            invitationStatus: "accepted",
          },
        },
        { new: true }
      ).populate("user", "name avatar");
    }

    if (!updated) {
      const existingSession = await RideSession.findOne({
        $or: [{ requesterRequestId: invitationOrRequestId }, { _id: invitationOrRequestId }],
        participants: currentUserId,
        status: { $in: ["accepted", "chatting", "agreed", "both_confirmed", "driver_search", "driver_assigned"] },
      });
      if (existingSession) {
        return res.status(200).json({ message: "Invitation already accepted", session: existingSession });
      }
      return res.status(409).json({ error: "Invitation is no longer available or the ride is full" });
    }

    const session = await getOrCreateGroupSession(updated, currentUserId);
    await RideRequest.updateMany(
      { user: currentUserId, status: { $in: ["waiting", "inviting"] } },
      {
        $set: {
          status: "partially_matched",
          sessionId: session._id,
        },
        $addToSet: { matchedUsers: updated.user._id || updated.user },
      }
    );
    const io = req.app.get("io");
    const accepter = await User.findById(currentUserId).select("name avatar");
    const participantIds = Array.from(
      new Set([...(session.participants || []).map(String), String(updated.user._id), String(currentUserId)])
    );

    const payload = {
      requestId: updated._id,
      sessionId: session._id,
      accepter: publicUser(accepter),
      requester: publicUser(updated.user),
      requesterName: updated.user?.name,
      commonSpot: session.commonSpot,
      departureTime: session.departureTime,
      destination: updated.destination?.destinationName || updated.metroName,
      participants: participantIds,
    };

    participantIds.forEach((uid) => {
      emitToUser(io, uid, "shared_ride:invitation_accepted", payload);
      emitToUser(io, uid, "shared_ride:session_created", payload);
      emitToUser(io, uid, "ride:request_accepted", payload);
    });
    emitToSession(io, session._id, "shared_ride:session_created", payload);

    res.status(201).json({
      message: "Invitation accepted. Open chat to agree on pickup and time.",
      session: {
        ...session.toObject(),
        otherUser: publicUser(updated.user),
      },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

exports.rejectSharedInvitation = async (req, res) => {
  try {
    const invitationOrRequestId = req.params.id || req.body.invitationId || req.body.requestId;
    if (!invitationOrRequestId) {
      return res.status(400).json({ error: "requestId is required" });
    }

    let rideRequest = await RideRequest.findOneAndUpdate(
      {
        invitations: { $elemMatch: { recipient: req.user.id, status: "pending" } },
        $or: [{ _id: invitationOrRequestId }, { "invitations._id": invitationOrRequestId }],
      },
      {
        $addToSet: { rejectedUsers: req.user.id },
        $set: {
          "invitations.$[inv].status": "rejected",
          "invitations.$[inv].respondedAt": new Date(),
        },
      },
      {
        new: true,
        arrayFilters: [{ "inv.recipient": new mongoose.Types.ObjectId(req.user.id), "inv.status": "pending" }],
      }
    );

    if (!rideRequest && mongoose.Types.ObjectId.isValid(invitationOrRequestId)) {
      rideRequest = await RideRequest.findOneAndUpdate(
        { _id: invitationOrRequestId },
        { $addToSet: { rejectedUsers: req.user.id } },
        { new: true }
      );
    }

    if (!rideRequest) {
      return res.status(404).json({ error: "Invitation not found" });
    }

    const io = req.app.get("io");
    emitToUser(io, rideRequest.user, "shared_ride:invitation_rejected", {
      requestId: rideRequest._id,
      rejectedBy: req.user.id,
    });
    emitToUser(io, rideRequest.user, "ride:request_rejected", {
      requestId: rideRequest._id,
      rejectedBy: req.user.id,
    });

    res.json({ message: "Invitation rejected" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

exports.getNearbyDrivers = async (req, res) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const passengers = Number(req.query.passengers || 2);
    const destLat = req.query.destLat != null ? Number(req.query.destLat) : null;
    const destLng = req.query.destLng != null ? Number(req.query.destLng) : null;

    if (!isValidCoord(lat, lng)) {
      return res.status(400).json({ error: "Valid lat and lng query params are required" });
    }

    const drivers = await User.find({
      isDriver: true,
      driverApproved: true,
      driverAvailability: { $in: ["available", "busy"] },
      lastLocation: {
        $nearSphere: {
          $geometry: { type: "Point", coordinates: [lng, lat] },
          $maxDistance: 5000,
        },
      },
    })
      .select("name vehicleType vehicleCapacity vehicleNumber gender driverAvailability driverRating isDriver driverApproved lastLocation")
      .lean();

    const scored = drivers
      .map((d) => {
        const evaluation = scoreDriverForGroup(d, {
          pickupLat: lat,
          pickupLng: lng,
          destLat,
          destLng,
          passengerCount: passengers,
        });
        return {
          _id: d._id,
          name: d.name,
          vehicleType: d.vehicleType || "Auto",
          vehicleCapacity: d.vehicleCapacity || 3,
          vehicleNumber: d.vehicleNumber || "",
          driverRating: d.driverRating || 4.7,
          driverAvailability: d.driverAvailability,
          ...evaluation,
        };
      })
      .sort((a, b) => b.score - a.score);

    res.json({ count: scored.length, drivers: scored });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

exports.getNearbyRequests = async (req, res) => {
  try {
    const { lat, lng, metroName, destinationName, destLat, destLng, womenOnly } = req.query;

    if (!isValidCoord(lat, lng)) {
      return res.status(400).json({ error: "Valid lat and lng are required" });
    }

    const query = {
      user: { $ne: req.user.id },
      status: { $in: ["waiting", "inviting"] },
      requestType: "shared_auto",
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
      sourceLocation: {
        $nearSphere: {
          $geometry: {
            type: "Point",
            coordinates: [parseFloat(lng), parseFloat(lat)],
          },
          $maxDistance: MATCH_RADIUS_METERS,
        },
      },
    };

    const destFilter = (destinationName || metroName || "").trim();
    if (destFilter) {
      query.$and = [
        {
          $or: [
            { metroName: { $regex: new RegExp(destFilter, "i") } },
            { "destination.destinationName": { $regex: new RegExp(destFilter, "i") } },
          ],
        },
      ];
    }

    const [requests, myUser, myActiveReq] = await Promise.all([
      RideRequest.find(query).populate("user", "name avatar gender").limit(25).lean(),
      User.findById(req.user.id).select("gender").lean(),
      RideRequest.findOne({ user: req.user.id, status: { $in: ["waiting", "inviting", "partially_matched"] } }).lean(),
    ]);

    const refRequest = myActiveReq || {
      sourceLat: parseFloat(lat),
      sourceLng: parseFloat(lng),
      destination: {
        destinationName: destFilter,
        destinationLat: destLat != null ? Number(destLat) : null,
        destinationLng: destLng != null ? Number(destLng) : null,
      },
      departureTime: new Date(),
      womenOnly: womenOnly === "true",
    };

    const formatted = requests
      .map((r) => {
        const compatibility = scorePassengerCompatibility(
          { ...refRequest, userGender: myUser?.gender },
          { ...r, userGender: r.user?.gender }
        );
        return {
          _id: r._id,
          id: r._id,
          user: publicUser(r.user),
          sourceLat: r.sourceLat,
          sourceLng: r.sourceLng,
          sourceAddress: r.sourceAddress,
          destination: r.destination,
          metroName: r.metroName || r.destination?.destinationName || "",
          metroLat: r.metroLat ?? r.destination?.destinationLat ?? null,
          metroLng: r.metroLng ?? r.destination?.destinationLng ?? null,
          departureTime: r.departureTime,
          womenOnly: Boolean(r.womenOnly),
          maxPassengers: r.maxPassengers || 3,
          status: r.status,
          distance: Number(haversineDistance(parseFloat(lat), parseFloat(lng), r.sourceLat, r.sourceLng).toFixed(2)),
          compatibility,
        };
      })
      .sort((a, b) => (b.compatibility?.score || 0) - (a.compatibility?.score || 0));

    res.json({
      count: formatted.length,
      requests: formatted,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getLiveClusters = async (req, res) => {
  try {
    const epsilonMeters = Number(req.query.epsilonMeters) || 600;
    const minPoints = Number(req.query.minPoints) || 2;
    const now = new Date();

    const activeRequests = await RideRequest.find({
      status: { $in: ["waiting", "inviting", "partially_matched"] },
      requestType: "shared_auto",
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    })
      .populate("user", "name")
      .lean();

    const items = activeRequests
      .filter((r) => isValidCoord(r.sourceLat, r.sourceLng))
      .map((r) => ({
        requestId: r._id,
        userId: r.user?._id || r.user,
        userName: r.user?.name || "Rider",
        lat: Number(r.sourceLat),
        lng: Number(r.sourceLng),
        destinationName: r.destination?.destinationName || r.metroName || "",
      }));

    const { clusters, noise } = runDBSCAN(items, { epsilonMeters, minPoints });

    res.json({
      count: clusters.length,
      clusters,
      groups: clusters, // compatibility alias
      unclusteredCount: noise.length,
    });
  } catch (error) {
    console.error("getLiveClusters:", error);
    res.status(500).json({ error: error.message });
  }
};

exports.getMyRideRequest = async (req, res) => {
  try {
    const rideRequest = await RideRequest.findOne({
      user: req.user.id,
      status: { $in: ["waiting", "inviting", "partially_matched", "matched", "driver_search", "driver_assigned"] },
    }).populate("acceptedUsers", "name avatar");

    if (!rideRequest) {
      return res.status(404).json({ message: "No active ride request found" });
    }

    res.json(rideRequest);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.cancelRideRequest = async (req, res) => {
  try {
    const io = req.app.get("io");
    const rideRequest = await RideRequest.findOneAndUpdate(
      { user: req.user.id, status: { $in: ["waiting", "inviting", "partially_matched"] } },
      { status: "cancelled", invitationStatus: "cancelled" },
      { new: true }
    );

    if (!rideRequest) {
      return res.status(404).json({ message: "No active request to cancel" });
    }

    const notifyIds = new Set([
      ...(rideRequest.invitedUsers || []).map(String),
      ...(rideRequest.acceptedUsers || []).map(String),
    ]);
    notifyIds.forEach((uid) => {
      emitToUser(io, uid, "shared_ride:expired", {
        requestId: rideRequest._id,
        reason: "cancelled",
      });
    });
    if (io) {
      io.emit("ride:request_cancelled", { requestId: String(rideRequest._id) });
    }

    res.json({ message: "Ride request cancelled", rideRequest });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.cancelStaleRequest = async (req, res) => {
  try {
    const rideRequest = await RideRequest.findOneAndUpdate(
      { user: req.user.id, status: { $in: ["waiting", "inviting"] } },
      { status: "cancelled", invitationStatus: "cancelled" },
      { new: true }
    );
    if (rideRequest && req.app.get("io")) {
      req.app.get("io").emit("ride:request_cancelled", { requestId: String(rideRequest._id) });
    }
    res.json({ cancelled: !!rideRequest });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.confirmMatch = async (req, res) => {
  try {
    const io = req.app.get("io");
    const rideRequest = await RideRequest.findOneAndUpdate(
      { user: req.user.id, status: "partially_matched", matchedGroupId: { $ne: null } },
      { status: "matched" },
      { new: true }
    );

    if (!rideRequest) {
      return res.status(404).json({ message: "No matched request found" });
    }

    emitToUser(io, req.user.id, "shared_ride:group_updated", {
      requestId: rideRequest._id,
      status: "matched",
    });

    res.json({ message: "Match confirmed!", rideRequest });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getDriverSharedOffers = async (req, res) => {
  try {
    const driver = await User.findById(req.user.id).select("isDriver driverApproved");
    if (!driver || !driver.isDriver || !driver.driverApproved) {
      return res.status(403).json({ error: "Approved driver account required" });
    }
    const now = new Date();
    const sessions = await RideSession.find({
      $or: [
        {
          status: "driver_search",
          "driverAssignment.status": "pending_offer",
          "driverAssignment.currentOfferDriverId": req.user.id,
          $or: [{ "driverAssignment.offerExpiresAt": null }, { "driverAssignment.offerExpiresAt": { $gt: now } }],
        },
        {
          status: { $in: ["driver_assigned", "ride_started"] },
          "driverAssignment.driverId": req.user.id,
        },
      ],
    })
      .populate("requesterUserId", "name phone")
      .populate("participants", "name phone")
      .sort({ updatedAt: -1 })
      .lean();

    const offers = sessions.map((s) => {
      const passengers = (s.participants || []).map((p) => ({
        name: p?.name || "Commuter",
        phone: p?.phone || "",
      }));
      const requesterName = s.requesterUserId?.name || passengers[0]?.name || "Commuter";
      return {
        sessionId: s._id,
        status: s.status,
        assignmentStatus: s.driverAssignment?.status,
        pickup: s.finalPickupPoint?.lat ? s.finalPickupPoint : s.commonSpot,
        destinationName: s.destinationName || "Metro / Destination",
        requesterName,
        passengerCount: passengers.length || 2,
        passengers,
        estimatedFare: s.estimatedFare || 60,
        distanceKm: s.driverAssignment?.distanceKm,
        etaMinutes: s.driverAssignment?.etaMinutes,
        score: s.driverAssignment?.score,
        explanation: s.driverAssignment?.explanation,
        offerExpiresAt: s.driverAssignment?.offerExpiresAt,
        departureTime: s.finalDepartureTime || s.finalTime || s.departureTime,
      };
    });

    res.json({ count: offers.length, offers });
  } catch (error) {
    console.error("getDriverSharedOffers:", error);
    res.status(500).json({ error: error.message });
  }
};

exports.batchDispatchDrivers = async (req, res) => {
  try {
    const io = req.app.get("io");
    const sessions = await RideSession.find({
      status: { $in: ["both_confirmed", "agreed", "driver_search"] },
      "driverAssignment.status": { $in: ["unassigned", "no_drivers"] },
    }).lean();

    const drivers = await User.find({
      isDriver: true,
      driverApproved: true,
      driverAvailability: "available",
    })
      .select("name phone vehicleType vehicleCapacity vehicleNumber driverRating driverAvailability isDriver driverApproved lastLocation")
      .lean();

    const groups = sessions
      .map((s) => {
        const pickup = s.finalPickupPoint?.lat ? s.finalPickupPoint : s.commonSpot;
        if (!pickup || !isValidCoord(pickup.lat, pickup.lng)) return null;
        return {
          sessionId: s._id,
          pickupLat: pickup.lat,
          pickupLng: pickup.lng,
          destLat: s.destinationLat,
          destLng: s.destinationLng,
          passengerCount: (s.participants || []).length || 2,
        };
      })
      .filter(Boolean);

    const assignments = assignDriversToGroups(groups, drivers);
    const results = [];
    for (const item of assignments) {
      try {
        const dispatched = await dispatchNextDriverOffer(item.group.sessionId, io);
        results.push({
          sessionId: item.group.sessionId,
          driverId: item.driver._id,
          algorithm: item.algorithm,
          score: item.evaluation.score,
          dispatchStatus: dispatched.status,
        });
      } catch (err) {
        results.push({ sessionId: item.group.sessionId, error: err.message });
      }
    }

    res.json({ matchedCount: results.length, assignments: results });
  } catch (error) {
    console.error("batchDispatchDrivers:", error);
    res.status(500).json({ error: error.message });
  }
};

async function expireSharedRideRequests(io) {
  const now = new Date();
  const expired = await RideRequest.find({
    status: { $in: ["waiting", "inviting"] },
    expiresAt: { $lte: now },
    acceptedUsers: { $size: 0 },
  });
  for (const rideRequest of expired) {
    rideRequest.status = "expired";
    rideRequest.invitationStatus = "expired";
    (rideRequest.invitations || []).forEach((inv) => {
      if (inv.status === "pending") inv.status = "expired";
    });
    await rideRequest.save();
    emitToUser(io, rideRequest.user, "shared_ride:expired", {
      requestId: rideRequest._id,
      message: "No nearby users accepted your shared ride request.",
    });
    (rideRequest.invitedUsers || []).forEach((uid) => {
      emitToUser(io, uid, "shared_ride:expired", { requestId: rideRequest._id });
    });
  }
}

exports.expireSharedRideRequests = expireSharedRideRequests;
exports.MATCH_RADIUS_METERS = MATCH_RADIUS_METERS;
exports.haversineDistance = haversineDistance;
exports.getNearestCommonSpot = getNearestCommonSpot;
exports.computeCentroid = computeCentroid;
exports.emitToUser = emitToUser;
exports.emitToSession = emitToSession;
exports.publicUser = publicUser;
exports.estimateFare = estimateFare;
exports.REQUEST_EXPIRY_MS = REQUEST_EXPIRY_MS;
