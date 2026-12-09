// controllers/rideSession.controller.js
// Accept/Reject flow, real-time chat with read receipts & presence,
// pickup & departure-time negotiation, dual/group confirmation,
// lifecycle management, and Phase 6 driver dispatch integration.

const mongoose = require("mongoose");
const RideRequest = require("../models/RideRequest");
const RideSession = require("../models/RideSession");
const ChatMessage = require("../models/ChatMessage");
const User = require("../models/User");
const { v4: uuidv4 } = require("uuid");
const {
  emitToUser,
  emitToSession,
  publicUser,
} = require("./sharedRide.controller");
const { isValidCoord } = require("../services/clusteringService");
const { optimizePickupPoint } = require("../services/pickupOptimizationService");
const {
  dispatchNextDriverOffer,
  acceptDriverOfferAtomic,
  rejectDriverOfferAndFallback,
} = require("../services/driverMatchingService");

const CHAT_IDLE_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes
const ACTIVE_CHAT_STATUSES = [
  "accepted",
  "chatting",
  "agreed",
  "both_confirmed",
  "driver_search",
  "driver_assigned",
  "ride_started",
];
const TERMINAL_STATUSES = ["cancelled", "completed", "expired", "rejected"];

function getIo(req) {
  return req.app.get("io");
}

function getOnlineUsersMap(req) {
  return req.app.get("onlineUsers");
}

function participantIds(session) {
  const ids = new Set((session.participants || []).map((p) => String(p._id || p)));
  if (session.requesterUserId) ids.add(String(session.requesterUserId._id || session.requesterUserId));
  if (session.accepterUserId) ids.add(String(session.accepterUserId._id || session.accepterUserId));
  return [...ids];
}

function isParticipant(session, userId) {
  return participantIds(session).includes(String(userId));
}

function allParticipantsAccepted(acceptedBy, session) {
  const needed = participantIds(session);
  const got = new Set((acceptedBy || []).map(String));
  return needed.length > 0 && needed.every((id) => got.has(id));
}

function buildOnlineUserIds(req, session) {
  const map = getOnlineUsersMap(req);
  if (!map) return [];
  return participantIds(session).filter((uid) => {
    const sockets = map.get(uid);
    return sockets && sockets.size > 0;
  });
}

async function computeAndPersistPickupRecommendation(session) {
  const pIds = participantIds(session);
  const [users, reqs] = await Promise.all([
    User.find({ _id: { $in: pIds } }).select("name avatar lastLocation").lean(),
    RideRequest.find({
      user: { $in: pIds },
      status: { $in: ["waiting", "inviting", "partially_matched", "matched", "driver_search", "driver_assigned"] },
    })
      .sort({ updatedAt: -1 })
      .lean(),
  ]);

  const reqByUser = new Map();
  reqs.forEach((r) => {
    if (!reqByUser.has(String(r.user))) reqByUser.set(String(r.user), r);
  });

  const passengers = users
    .map((u) => {
      const reqDoc = reqByUser.get(String(u._id));
      const coords = u.lastLocation?.coordinates;
      const lat = reqDoc?.sourceLat ?? (Array.isArray(coords) ? coords[1] : null);
      const lng = reqDoc?.sourceLng ?? (Array.isArray(coords) ? coords[0] : null);
      if (!isValidCoord(lat, lng)) return null;
      return {
        userId: String(u._id),
        name: u.name || "Rider",
        lat: Number(lat),
        lng: Number(lng),
      };
    })
    .filter(Boolean);

  if (passengers.length === 0) return null;

  const destination = isValidCoord(session.destinationLat, session.destinationLng)
    ? { lat: session.destinationLat, lng: session.destinationLng }
    : null;

  const recommendation = await optimizePickupPoint({ passengers, destination });
  session.pickupRecommendation = recommendation;
  if (!session.commonSpot || !isValidCoord(session.commonSpot.lat, session.commonSpot.lng)) {
    session.commonSpot = {
      lat: recommendation.recommended.lat,
      lng: recommendation.recommended.lng,
      name: recommendation.recommended.name,
      address: recommendation.recommended.address,
    };
  }
  await session.save();
  return recommendation;
}

async function createSystemMessage(io, session, senderId, text, messageType = "system", metadata = null) {
  const msg = await ChatMessage.create({
    rideSession: session._id,
    sender: senderId,
    text,
    messageType,
    metadata,
    deliveredTo: [senderId],
    readBy: [{ user: senderId, readAt: new Date() }],
  });
  await msg.populate("sender", "name avatar");
  if (io) {
    const payload = { sessionId: String(session._id), message: msg.toObject() };
    emitToSession(io, session._id, "ride:chat_message", payload);
    participantIds(session).forEach((uid) => {
      if (uid !== String(senderId)) emitToUser(io, uid, "ride:chat_message", payload);
    });
  }
  return msg;
}

async function finalizeBookingForSession(session, io) {
  const allUserIds = participantIds(session);
  const groupId = session.groupId || uuidv4();
  session.groupId = groupId;
  session.status = "both_confirmed";
  session.requesterConfirmed = true;
  session.accepterConfirmed = true;
  session.confirmedParticipants = allUserIds;
  if (session.finalTime && !session.departureTime) {
    session.departureTime = session.finalTime;
  }
  await session.save();

  const commonSpot =
    (session.finalPickupPoint?.lat ? session.finalPickupPoint : null) ||
    session.commonSpot || {
      lat: 0,
      lng: 0,
      name: "Meetup Point",
      address: "",
    };

  const departureTime = session.finalDepartureTime || session.finalTime || session.departureTime || new Date();

  const matchingReqs = await RideRequest.find({
    $or: [
      { _id: session.requesterRequestId },
      { user: { $in: allUserIds }, status: { $in: ["waiting", "inviting", "partially_matched"] } },
    ],
  }).select("_id");

  await RideRequest.updateMany(
    { _id: { $in: matchingReqs.map((r) => r._id) } },
    {
      $set: {
        status: "matched",
        departureTime: new Date(departureTime),
        commonSpot,
        commonPickupPoint: commonSpot,
        commonPickupPointName: commonSpot.name || "",
        matchedGroupId: groupId,
        matchedWith: allUserIds,
      },
    }
  );

  const payload = {
    sessionId: String(session._id),
    groupId,
    commonSpot,
    departureTime: new Date(departureTime).toISOString(),
    seats: allUserIds.length,
    bookedBy: String(session.requesterUserId?._id || session.requesterUserId),
    bookedRiderIds: allUserIds,
    redirect: true,
  };

  if (io) {
    emitToSession(io, session._id, "ride:booked", payload);
    allUserIds.forEach((uid) => {
      emitToUser(io, uid, "ride:booked", payload);
    });
    io.emit("ride:riders_booked", { bookedRiderIds: allUserIds });
  }

  return payload;
}

// ─── Accept / Reject request (legacy body shape) ──────────────────────────
exports.acceptRequest = async (req, res) => {
  req.params.id = req.params.id || req.body.requestId;
  return require("./sharedRide.controller").acceptSharedInvitation(req, res);
};

exports.rejectRequest = async (req, res) => {
  req.params.id = req.params.id || req.body.requestId;
  return require("./sharedRide.controller").rejectSharedInvitation(req, res);
};

// ─── Get my active sessions (excludes cancelled/completed/expired/rejected) ─
exports.getMySessions = async (req, res) => {
  try {
    const userId = req.user.id;
    const onlineUsers = getOnlineUsersMap(req);

    const sessions = await RideSession.find({
      $or: [{ requesterUserId: userId }, { accepterUserId: userId }, { participants: userId }],
      status: { $nin: TERMINAL_STATUSES },
    })
      .populate("requesterUserId", "name avatar gender")
      .populate("accepterUserId", "name avatar gender")
      .populate("participants", "name avatar gender")
      .sort({ updatedAt: -1 })
      .lean();

    const list = await Promise.all(
      sessions.map(async (s) => {
        const reqId = s.requesterUserId?._id?.toString() || String(s.requesterUserId);
        const other = reqId === userId ? s.accepterUserId : s.requesterUserId;
        const unreadCount = await ChatMessage.countDocuments({
          rideSession: s._id,
          sender: { $ne: userId },
          "readBy.user": { $ne: userId },
        });
        const participantsList = (s.participants || []).map((p) => ({
          _id: p._id,
          name: p.name,
          avatar: p.avatar || null,
          gender: p.gender || null,
          isOnline: Boolean(onlineUsers?.get(String(p._id))?.size),
        }));

        return {
          _id: s._id,
          otherUser: other,
          isRequester: reqId === userId,
          requesterRequestId: s.requesterRequestId,
          status: s.status,
          participants: participantsList,
          unreadCount,
          lastMessageAt: s.lastMessageAt,
          destinationName: s.destinationName || "",
          commonSpot: s.finalPickupPoint?.lat ? s.finalPickupPoint : s.commonSpot,
          pickupProposal: s.pickupProposal,
          finalPickupPoint: s.finalPickupPoint,
          departureTime: s.finalDepartureTime || s.finalTime || s.departureTime,
          proposedTime: s.proposedTime,
          proposedBy: s.proposedBy,
          finalTime: s.finalTime,
          finalTimeProposedBy: s.finalTimeProposedBy,
          finalTimeAccepted: s.finalTimeAccepted,
          driverAssignment: s.driverAssignment || null,
        };
      })
    );

    res.json({ sessions: list });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

// ─── Get single session (for chat popup & detail page) ────────────────────
exports.getSession = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const userId = req.user.id;

    const session = await RideSession.findById(sessionId)
      .populate("requesterUserId", "name avatar gender")
      .populate("accepterUserId", "name avatar gender")
      .populate("participants", "name avatar gender")
      .populate("driverAssignment.driverId", "name phone vehicleType vehicleNumber driverRating");

    if (!session) {
      return res.status(404).json({ error: "Session not found" });
    }

    if (!isParticipant(session, userId)) {
      return res.status(403).json({ error: "Forbidden" });
    }

    if (session.status === "expired" || session.status === "rejected") {
      return res.status(400).json({ error: "Session no longer active", status: session.status });
    }

    if (!session.pickupRecommendation && ACTIVE_CHAT_STATUSES.includes(session.status)) {
      try {
        await computeAndPersistPickupRecommendation(session);
      } catch (e) {
        console.warn("pickupRecommendation compute:", e.message);
      }
    }

    const requesterId = String(session.requesterUserId?._id || session.requesterUserId);
    const other =
      requesterId === userId
        ? session.accepterUserId
        : session.requesterUserId;
    const onlineUserIds = buildOnlineUserIds(req, session);

    const participantsWithPresence = (session.participants || []).map((p) => {
      const obj = p.toObject ? p.toObject() : p;
      return {
        ...obj,
        isOnline: onlineUserIds.includes(String(obj._id)),
      };
    });

    res.json({
      _id: session._id,
      status: session.status,
      isTerminal: TERMINAL_STATUSES.includes(session.status),
      otherUser: publicUser(other),
      isRequester: requesterId === userId,
      requesterConfirmed: session.requesterConfirmed,
      accepterConfirmed: session.accepterConfirmed,
      participants: participantsWithPresence,
      onlineUserIds,
      confirmedParticipants: session.confirmedParticipants || [],
      commonSpot: session.finalPickupPoint?.lat ? session.finalPickupPoint : session.commonSpot,
      pickupProposal: session.pickupProposal,
      finalPickupPoint: session.finalPickupPoint,
      pickupRecommendation: session.pickupRecommendation,
      timeProposal: session.timeProposal,
      finalDepartureTime: session.finalDepartureTime,
      destinationName: session.destinationName,
      destinationLat: session.destinationLat,
      destinationLng: session.destinationLng,
      estimatedFare: session.estimatedFare,
      maxPassengers: session.maxPassengers,
      departureTime: session.finalDepartureTime || session.finalTime || session.departureTime,
      lastMessageAt: session.lastMessageAt,
      proposedTime: session.proposedTime || session.timeProposal?.departureTime,
      proposedBy: session.proposedBy || session.timeProposal?.proposedBy,
      finalTime: session.finalTime || session.finalDepartureTime,
      finalTimeProposedBy: session.finalTimeProposedBy,
      finalTimeAccepted: session.finalTimeAccepted || Boolean(session.finalDepartureTime),
      driverAssignment: session.driverAssignment || null,
      personalRideId: session.personalRideId,
      cancelledBy: session.cancelledBy || null,
      cancelReason: session.cancelReason || "",
      completedAt: session.completedAt || null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

// ─── Get messages for session (supports ?since=ISO for reconnect sync) ────
exports.getMessages = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const userId = req.user.id;
    const { since } = req.query;

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const filter = { rideSession: sessionId };
    if (since) {
      const sinceDate = new Date(since);
      if (!Number.isNaN(sinceDate.getTime())) {
        filter.createdAt = { $gt: sinceDate };
      }
    }

    const messages = await ChatMessage.find(filter)
      .populate("sender", "name avatar")
      .sort({ createdAt: 1 })
      .lean();

    res.json({ messages });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

// ─── Send message + update lastMessageAt, deliveredTo, broadcast ──────────
exports.sendMessage = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { text } = req.body;
    const io = getIo(req);
    const userId = req.user.id;

    if (!text || !text.trim()) {
      return res.status(400).json({ error: "Message text is required" });
    }

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) {
      return res.status(403).json({ error: "Forbidden" });
    }
    if (!ACTIVE_CHAT_STATUSES.includes(session.status)) {
      return res.status(400).json({ error: `Cannot send messages when ride is ${session.status}` });
    }

    if (session.status === "accepted") {
      session.status = "chatting";
    }
    session.lastMessageAt = new Date();
    await session.save();

    const onlineUserIds = buildOnlineUserIds(req, session);
    const deliveredTo = Array.from(new Set([userId, ...onlineUserIds]));

    const msg = await ChatMessage.create({
      rideSession: sessionId,
      sender: userId,
      text: text.trim(),
      messageType: "text",
      deliveredTo,
      readBy: [{ user: userId, readAt: new Date() }],
    });
    await msg.populate("sender", "name avatar");

    const msgObj = msg.toObject();
    if (io) {
      const payload = { sessionId: String(sessionId), message: msgObj };
      emitToSession(io, sessionId, "ride:chat_message", payload);
      emitToSession(io, sessionId, "shared_ride:message", payload);
      participantIds(session).forEach((uid) => {
        if (uid !== String(userId)) {
          emitToUser(io, uid, "ride:chat_message", payload);
          emitToUser(io, uid, "shared_ride:message", payload);
        }
      });
    }

    res.status(201).json({ message: msgObj });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

// ─── Mark messages read (persisted in MongoDB) ────────────────────────────
exports.markMessagesRead = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { messageIds } = req.body || {};
    const userId = req.user.id;
    const io = getIo(req);

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const query = {
      rideSession: sessionId,
      sender: { $ne: userId },
      "readBy.user": { $ne: userId },
    };
    if (Array.isArray(messageIds) && messageIds.length > 0) {
      const validIds = messageIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
      if (validIds.length > 0) query._id = { $in: validIds };
    }

    const readAt = new Date();
    const result = await ChatMessage.updateMany(query, {
      $addToSet: {
        deliveredTo: userId,
        readBy: { user: userId, readAt },
      },
    });

    if (io && result.modifiedCount > 0) {
      const eventPayload = {
        sessionId: String(sessionId),
        userId: String(userId),
        readAt: readAt.toISOString(),
        updatedCount: result.modifiedCount,
      };
      emitToSession(io, sessionId, "ride:messages_read", eventPayload);
      participantIds(session).forEach((uid) => {
        if (uid !== String(userId)) emitToUser(io, uid, "ride:messages_read", eventPayload);
      });
    }

    res.json({
      updatedCount: result.modifiedCount || 0,
      readAt: readAt.toISOString(),
    });
  } catch (err) {
    console.error("markMessagesRead:", err);
    res.status(500).json({ error: err.message });
  }
};

// ─── Phase 5: Pickup Optimization & Mutual Proposal Negotiation ───────────
exports.getPickupRecommendation = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const userId = req.user.id;
    const maxWalkingMeters = Number(req.query.maxWalkingMeters) || 800;

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) return res.status(403).json({ error: "Forbidden" });

    if (req.query.refresh === "true" || !session.pickupRecommendation) {
      const pIds = participantIds(session);
      const [users, reqs] = await Promise.all([
        User.find({ _id: { $in: pIds } }).select("name lastLocation").lean(),
        RideRequest.find({ user: { $in: pIds } }).sort({ updatedAt: -1 }).lean(),
      ]);
      const reqByUser = new Map();
      reqs.forEach((r) => {
        if (!reqByUser.has(String(r.user))) reqByUser.set(String(r.user), r);
      });
      const passengers = users
        .map((u) => {
          const r = reqByUser.get(String(u._id));
          const coords = u.lastLocation?.coordinates;
          const lat = r?.sourceLat ?? (Array.isArray(coords) ? coords[1] : null);
          const lng = r?.sourceLng ?? (Array.isArray(coords) ? coords[0] : null);
          if (!isValidCoord(lat, lng)) return null;
          return { userId: String(u._id), name: u.name || "Rider", lat: Number(lat), lng: Number(lng) };
        })
        .filter(Boolean);

      if (passengers.length === 0) {
        return res.status(400).json({ error: "No valid passenger locations available for pickup optimization" });
      }
      const recommendation = await optimizePickupPoint({
        passengers,
        destination: isValidCoord(session.destinationLat, session.destinationLng)
          ? { lat: session.destinationLat, lng: session.destinationLng }
          : null,
        maxWalkingMeters,
      });
      session.pickupRecommendation = recommendation;
      await session.save();
    }

    res.json({ recommendation: session.pickupRecommendation });
  } catch (err) {
    console.error("getPickupRecommendation:", err);
    res.status(500).json({ error: err.message });
  }
};

exports.proposePickup = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { lat, lng, name, address, score, explanation } = req.body || {};
    const userId = req.user.id;
    const io = getIo(req);

    if (!isValidCoord(lat, lng)) {
      return res.status(400).json({ error: "Valid lat and lng are required for pickup proposal" });
    }

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) return res.status(403).json({ error: "Forbidden" });
    if (!ACTIVE_CHAT_STATUSES.includes(session.status)) {
      return res.status(400).json({ error: `Session is ${session.status}` });
    }

    session.pickupProposal = {
      lat: Number(lat),
      lng: Number(lng),
      name: (name || "Proposed Pickup Point").trim(),
      address: address || `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`,
      score: score != null ? Number(score) : null,
      explanation: explanation || "",
      proposedBy: userId,
      acceptedBy: [userId],
      rejectedBy: [],
      status: "pending",
    };
    session.lastMessageAt = new Date();
    await session.save();

    const payload = {
      sessionId: String(sessionId),
      pickupProposal: session.pickupProposal,
      proposedBy: userId,
    };
    if (io) {
      emitToSession(io, sessionId, "ride:pickup_proposed", payload);
      participantIds(session).forEach((uid) => {
        if (uid !== String(userId)) emitToUser(io, uid, "ride:pickup_proposed", payload);
      });
    }
    await createSystemMessage(
      io,
      session,
      userId,
      `Proposed pickup point: ${session.pickupProposal.name}`,
      "pickup_proposal",
      session.pickupProposal
    );

    res.json({ pickupProposal: session.pickupProposal, session: session.toObject() });
  } catch (err) {
    console.error("proposePickup:", err);
    res.status(500).json({ error: err.message });
  }
};

exports.acceptPickup = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const userId = req.user.id;
    const io = getIo(req);

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) return res.status(403).json({ error: "Forbidden" });
    if (!session.pickupProposal || session.pickupProposal.status !== "pending") {
      return res.status(400).json({ error: "No pending pickup proposal to accept" });
    }

    const acceptedSet = new Set((session.pickupProposal.acceptedBy || []).map(String));
    acceptedSet.add(String(userId));
    session.pickupProposal.acceptedBy = [...acceptedSet];

    const finalized = allParticipantsAccepted(session.pickupProposal.acceptedBy, session);
    if (finalized) {
      session.pickupProposal.status = "accepted";
      const agreedSpot = {
        lat: session.pickupProposal.lat,
        lng: session.pickupProposal.lng,
        name: session.pickupProposal.name,
        address: session.pickupProposal.address,
        score: session.pickupProposal.score,
        explanation: session.pickupProposal.explanation,
      };
      session.finalPickupPoint = agreedSpot;
      session.commonSpot = {
        lat: agreedSpot.lat,
        lng: agreedSpot.lng,
        name: agreedSpot.name,
        address: agreedSpot.address,
      };
    }
    await session.save();

    const payload = {
      sessionId: String(sessionId),
      pickupProposal: session.pickupProposal,
      finalPickupPoint: session.finalPickupPoint || null,
      commonSpot: session.commonSpot || null,
      finalized,
    };
    const eventName = finalized ? "ride:pickup_finalized" : "ride:pickup_updated";
    if (io) {
      emitToSession(io, sessionId, eventName, payload);
      participantIds(session).forEach((uid) => {
        emitToUser(io, uid, eventName, payload);
      });
    }

    res.json(payload);
  } catch (err) {
    console.error("acceptPickup:", err);
    res.status(500).json({ error: err.message });
  }
};

exports.rejectPickup = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const userId = req.user.id;
    const io = getIo(req);

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) return res.status(403).json({ error: "Forbidden" });
    if (!session.pickupProposal || session.pickupProposal.status !== "pending") {
      return res.status(400).json({ error: "No pending pickup proposal to reject" });
    }

    const rejectedSet = new Set((session.pickupProposal.rejectedBy || []).map(String));
    rejectedSet.add(String(userId));
    session.pickupProposal.rejectedBy = [...rejectedSet];
    session.pickupProposal.status = "rejected";
    await session.save();

    const payload = {
      sessionId: String(sessionId),
      pickupProposal: session.pickupProposal,
      rejectedBy: userId,
    };
    if (io) {
      emitToSession(io, sessionId, "ride:pickup_rejected", payload);
      participantIds(session).forEach((uid) => {
        if (uid !== String(userId)) emitToUser(io, uid, "ride:pickup_rejected", payload);
      });
    }

    res.json(payload);
  } catch (err) {
    console.error("rejectPickup:", err);
    res.status(500).json({ error: err.message });
  }
};

// ─── Propose time (either user can propose; visible to all participants) ───
exports.proposeTime = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { proposedTime: proposedTimeStr } = req.body;
    const io = getIo(req);
    const userId = req.user.id;

    if (!proposedTimeStr) {
      return res.status(400).json({ error: "proposedTime is required (ISO string)" });
    }
    const proposedTime = new Date(proposedTimeStr);
    if (Number.isNaN(proposedTime.getTime())) {
      return res.status(400).json({ error: "Invalid proposedTime" });
    }

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) return res.status(403).json({ error: "Forbidden" });
    if (!ACTIVE_CHAT_STATUSES.includes(session.status)) {
      return res.status(400).json({ error: "Session is no longer active" });
    }

    session.proposedTime = proposedTime;
    session.proposedBy = userId;
    session.timeProposal = {
      departureTime: proposedTime,
      proposedBy: userId,
      acceptedBy: [userId],
      rejectedBy: [],
      status: "pending",
    };
    session.lastMessageAt = new Date();
    await session.save();

    const payload = {
      sessionId: String(sessionId),
      proposedTime: proposedTime.toISOString(),
      proposedBy: userId,
      timeProposal: session.timeProposal,
    };
    if (io) {
      emitToSession(io, sessionId, "ride:time_proposed", payload);
      participantIds(session).forEach((uid) => {
        if (uid !== String(userId)) emitToUser(io, uid, "ride:time_proposed", payload);
      });
    }

    res.json({
      session: session.toObject(),
      proposedTime: proposedTime.toISOString(),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

exports.acceptProposedTime = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const userId = req.user.id;
    const io = getIo(req);

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) return res.status(403).json({ error: "Forbidden" });
    if (!session.timeProposal?.departureTime || session.timeProposal.status !== "pending") {
      return res.status(400).json({ error: "No pending departure time proposal" });
    }

    const accepted = new Set((session.timeProposal.acceptedBy || []).map(String));
    accepted.add(String(userId));
    session.timeProposal.acceptedBy = [...accepted];

    const finalized = allParticipantsAccepted(session.timeProposal.acceptedBy, session);
    if (finalized) {
      session.timeProposal.status = "accepted";
      session.finalDepartureTime = session.timeProposal.departureTime;
      session.finalTime = session.timeProposal.departureTime;
      session.departureTime = session.timeProposal.departureTime;
    }
    await session.save();

    const payload = {
      sessionId: String(sessionId),
      timeProposal: session.timeProposal,
      finalDepartureTime: session.finalDepartureTime,
      finalized,
    };
    if (io) {
      const ev = finalized ? "ride:time_finalized" : "ride:time_updated";
      emitToSession(io, sessionId, ev, payload);
      participantIds(session).forEach((uid) => emitToUser(io, uid, ev, payload));
    }

    res.json(payload);
  } catch (err) {
    console.error("acceptProposedTime:", err);
    res.status(500).json({ error: err.message });
  }
};

exports.rejectProposedTime = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const userId = req.user.id;
    const io = getIo(req);

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) return res.status(403).json({ error: "Forbidden" });
    if (!session.timeProposal || session.timeProposal.status !== "pending") {
      return res.status(400).json({ error: "No pending departure time proposal" });
    }

    session.timeProposal.status = "rejected";
    session.timeProposal.rejectedBy = Array.from(
      new Set([...(session.timeProposal.rejectedBy || []).map(String), String(userId)])
    );
    await session.save();

    const payload = { sessionId: String(sessionId), timeProposal: session.timeProposal, rejectedBy: userId };
    if (io) {
      emitToSession(io, sessionId, "ride:time_rejected", payload);
      participantIds(session).forEach((uid) => {
        if (uid !== String(userId)) emitToUser(io, uid, "ride:time_rejected", payload);
      });
    }

    res.json(payload);
  } catch (err) {
    console.error("rejectProposedTime:", err);
    res.status(500).json({ error: err.message });
  }
};

// ─── Set final time (proposer locks time; other user confirms) ────────────
exports.setFinalTime = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { finalTime: finalTimeStr } = req.body;
    const io = getIo(req);
    const userId = req.user.id;

    if (!finalTimeStr) {
      return res.status(400).json({ error: "finalTime is required (ISO string)" });
    }

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) return res.status(403).json({ error: "Forbidden" });
    if (!ACTIVE_CHAT_STATUSES.includes(session.status)) {
      return res.status(400).json({ error: "Session is no longer active" });
    }

    const finalTime = new Date(finalTimeStr);
    session.finalTime = finalTime;
    session.finalTimeProposedBy = userId;
    session.finalTimeAccepted = false;
    await session.save();

    const payload = {
      sessionId: String(sessionId),
      finalTime: finalTime.toISOString(),
      commonSpot: session.finalPickupPoint?.lat ? session.finalPickupPoint : session.commonSpot,
      proposedBy: userId,
    };
    if (io) {
      emitToSession(io, sessionId, "ride:final_time_proposed", payload);
      participantIds(session).forEach((uid) => {
        if (uid !== String(userId)) emitToUser(io, uid, "ride:final_time_proposed", payload);
      });
    }

    res.json({
      session: session.toObject(),
      finalTime: finalTime.toISOString(),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

// ─── Accept final time ────────────────────────────────────────────────────
exports.acceptFinalTime = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const io = getIo(req);
    const userId = req.user.id;

    const session = await RideSession.findById(sessionId).populate("requesterUserId", "name avatar");
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) return res.status(403).json({ error: "Forbidden" });
    if (!session.finalTime || !session.finalTimeProposedBy) {
      return res.status(400).json({ error: "No final time has been proposed" });
    }
    if (session.finalTimeProposedBy.toString() === userId) {
      return res.status(400).json({ error: "You proposed the final time; another participant must accept" });
    }
    if (session.finalTimeAccepted) {
      return res.status(400).json({ error: "Final time already accepted" });
    }

    session.finalTimeAccepted = true;
    session.finalDepartureTime = session.finalTime;
    session.departureTime = session.finalTime;
    const booking = await finalizeBookingForSession(session, io);

    res.json({
      message: "Ride confirmed! Both parties agreed.",
      session: session.toObject(),
      booking,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

// ─── Reject final time ────────────────────────────────────────────────────
exports.rejectFinalTime = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const io = getIo(req);
    const userId = req.user.id;

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) return res.status(403).json({ error: "Forbidden" });
    if (session.finalTimeProposedBy?.toString() === userId) {
      return res.status(400).json({ error: "You proposed the final time; you cannot reject it" });
    }

    session.finalTime = null;
    session.finalTimeProposedBy = null;
    session.finalTimeAccepted = false;
    await session.save();

    if (io) {
      emitToSession(io, sessionId, "ride:final_time_rejected", { sessionId });
      participantIds(session).forEach((uid) => {
        if (uid !== String(userId)) emitToUser(io, uid, "ride:final_time_rejected", { sessionId });
      });
    }

    res.json({ message: "Final time rejected. You can propose a new time.", session: session.toObject() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

// ─── Confirm (current user marks self confirmed; when all/both confirm → book) ─
exports.confirmRide = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const io = getIo(req);
    const userId = req.user.id;

    const session = await RideSession.findById(sessionId).populate("requesterUserId", "name avatar");
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) return res.status(403).json({ error: "Forbidden" });
    if (TERMINAL_STATUSES.includes(session.status)) {
      return res.status(400).json({ error: `Session is ${session.status}` });
    }
    if (session.status === "both_confirmed" || session.status === "driver_search" || session.status === "driver_assigned") {
      return res.json({ message: "Ride already confirmed.", session: session.toObject() });
    }

    const requesterId = session.requesterUserId._id.toString();
    if (userId === requesterId) session.requesterConfirmed = true;
    else session.accepterConfirmed = true;

    const confirmedSet = new Set((session.confirmedParticipants || []).map(String));
    confirmedSet.add(String(userId));
    session.confirmedParticipants = [...confirmedSet];
    await session.save();

    if (io) {
      const payload = {
        sessionId: String(sessionId),
        confirmedBy: userId,
        requesterConfirmed: session.requesterConfirmed,
        accepterConfirmed: session.accepterConfirmed,
        confirmedParticipants: session.confirmedParticipants,
      };
      emitToSession(io, sessionId, "ride:other_confirmed", payload);
      participantIds(session).forEach((uid) => {
        if (uid !== String(userId)) emitToUser(io, uid, "ride:other_confirmed", payload);
      });
    }

    const allConfirmed =
      allParticipantsAccepted(session.confirmedParticipants, session) ||
      (session.requesterConfirmed && session.accepterConfirmed && participantIds(session).length <= 2);

    if (allConfirmed) {
      const booking = await finalizeBookingForSession(session, io);
      return res.json({
        message: "Ride confirmed! Both parties agreed.",
        session: session.toObject(),
        booking,
      });
    }

    res.json({
      message: "You confirmed. Waiting for the other participant(s) to confirm.",
      session: session.toObject(),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

// ─── Session Lifecycle: Cancel & Complete ─────────────────────────────────
exports.cancelSession = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { reason } = req.body || {};
    const userId = req.user.id;
    const io = getIo(req);

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) return res.status(403).json({ error: "Forbidden" });
    if (session.status === "completed") {
      return res.status(400).json({ error: "Completed ride cannot be cancelled" });
    }
    if (session.status === "cancelled") {
      return res.json({ message: "Session already cancelled", session: session.toObject() });
    }

    const assignedDriverId = session.driverAssignment?.driverId;
    const offeredDriverId = session.driverAssignment?.currentOfferDriverId;

    session.status = "cancelled";
    session.cancelledBy = userId;
    session.cancelReason = reason || "Cancelled by participant";
    if (session.driverAssignment) {
      session.driverAssignment.status = "failed";
      session.driverAssignment.currentOfferDriverId = null;
      session.driverAssignment.offerExpiresAt = null;
    }
    await session.save();

    if (assignedDriverId) {
      await User.updateOne(
        { _id: assignedDriverId, driverAvailability: "on_ride" },
        { $set: { driverAvailability: "available" } }
      );
    }

    await RideRequest.updateMany(
      { _id: session.requesterRequestId, status: { $ne: "completed" } },
      { $set: { status: "cancelled", invitationStatus: "cancelled" } }
    );

    const payload = {
      sessionId: String(sessionId),
      cancelledBy: userId,
      reason: session.cancelReason,
    };
    if (io) {
      emitToSession(io, sessionId, "ride:session_cancelled", payload);
      participantIds(session).forEach((uid) => emitToUser(io, uid, "ride:session_cancelled", payload));
      if (assignedDriverId) emitToUser(io, assignedDriverId, "ride:session_cancelled", payload);
      if (offeredDriverId) emitToUser(io, offeredDriverId, "driver:offer_expired", payload);
    }

    res.json({ message: "Ride session cancelled", session: session.toObject() });
  } catch (err) {
    console.error("cancelSession:", err);
    res.status(500).json({ error: err.message });
  }
};

exports.completeSession = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const userId = req.user.id;
    const io = getIo(req);

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    const isDriverOfSession =
      session.driverAssignment?.driverId && String(session.driverAssignment.driverId) === String(userId);
    if (!isParticipant(session, userId) && !isDriverOfSession) {
      return res.status(403).json({ error: "Forbidden" });
    }
    if (session.status === "cancelled" || session.status === "expired") {
      return res.status(400).json({ error: `Cannot complete a ${session.status} session` });
    }

    session.status = "completed";
    session.completedAt = new Date();
    await session.save();

    if (session.driverAssignment?.driverId) {
      await User.updateOne(
        { _id: session.driverAssignment.driverId, driverAvailability: "on_ride" },
        { $set: { driverAvailability: "available" } }
      );
    }

    const pIds = participantIds(session);
    await RideRequest.updateMany(
      {
        $or: [
          { _id: session.requesterRequestId },
          { user: { $in: pIds }, status: { $in: ["matched", "driver_search", "driver_assigned", "ride_started"] } },
        ],
      },
      { $set: { status: "completed" } }
    );

    const payload = {
      sessionId: String(sessionId),
      destinationName: session.destinationName || session.destination?.name || "",
      completedAt: session.completedAt.toISOString(),
    };
    if (io) {
      emitToSession(io, sessionId, "ride:session_completed", payload);
      pIds.forEach((uid) => emitToUser(io, uid, "ride:session_completed", payload));
    }

    res.json({ message: "Ride marked as completed", session: session.toObject() });
  } catch (err) {
    console.error("completeSession:", err);
    res.status(500).json({ error: err.message });
  }
};

// ─── Phase 6: Driver Matching & Offer Workflow for Shared Session ─────────
exports.findDriverForSession = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const userId = req.user.id;
    const io = getIo(req);

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) return res.status(403).json({ error: "Forbidden" });

    if (session.driverAssignment?.status === "assigned") {
      return res.json({ status: "already_assigned", session: session.toObject() });
    }
    if (!["both_confirmed", "agreed", "driver_search"].includes(session.status)) {
      return res.status(400).json({ error: "Confirm the ride group before searching for a driver" });
    }

    if (!session.commonSpot?.lat && !session.finalPickupPoint?.lat) {
      await computeAndPersistPickupRecommendation(session);
    }

    const dispatch = await dispatchNextDriverOffer(sessionId, io, { resetTried: true });
    res.json({
      status: dispatch.status,
      driver: dispatch.driver
        ? {
            _id: dispatch.driver._id,
            name: dispatch.driver.name,
            vehicleType: dispatch.driver.vehicleType,
          }
        : null,
      evaluation: dispatch.evaluation || null,
      session: dispatch.session?.toObject?.() || dispatch.session,
    });
  } catch (err) {
    console.error("findDriverForSession:", err);
    res.status(500).json({ error: err.message });
  }
};

exports.driverAcceptOffer = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const io = getIo(req);
    const result = await acceptDriverOfferAtomic(sessionId, req.user.id, io);
    if (!result.ok) {
      return res.status(result.code || 409).json({ error: result.error });
    }
    res.json({
      message: "Shared ride assigned to you!",
      session: result.session,
      assignment: result.assignment,
    });
  } catch (err) {
    console.error("driverAcceptOffer:", err);
    res.status(500).json({ error: err.message });
  }
};

exports.driverRejectOffer = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const io = getIo(req);
    const result = await rejectDriverOfferAndFallback(sessionId, req.user.id, io);
    if (!result.ok) {
      return res.status(result.code || 404).json({ error: result.error });
    }
    res.json({
      message: "Offer declined. Searching for another eligible driver.",
      nextStatus: result.nextResult?.status,
    });
  } catch (err) {
    console.error("driverRejectOffer:", err);
    res.status(500).json({ error: err.message });
  }
};

exports.driverStartSharedRide = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { otp } = req.body || {};
    const io = getIo(req);

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (String(session.driverAssignment?.driverId) !== String(req.user.id)) {
      return res.status(403).json({ error: "Not assigned to this shared ride" });
    }
    if (session.status !== "driver_assigned") {
      return res.status(400).json({ error: "Ride cannot be started in current state" });
    }
    if (session.driverAssignment?.otp && String(otp).trim() !== String(session.driverAssignment.otp)) {
      return res.status(400).json({ error: "Invalid OTP" });
    }

    session.status = "ride_started";
    await session.save();
    await RideRequest.updateMany(
      { _id: session.requesterRequestId },
      { $set: { status: "ride_started" } }
    );

    const payload = { sessionId: String(sessionId), status: "ride_started" };
    if (io) {
      emitToSession(io, sessionId, "ride:shared_started", payload);
      participantIds(session).forEach((uid) => emitToUser(io, uid, "ride:shared_started", payload));
    }

    res.json({ message: "Shared ride started", session: session.toObject() });
  } catch (err) {
    console.error("driverStartSharedRide:", err);
    res.status(500).json({ error: err.message });
  }
};

// ─── Expire session (5 min idle or manual close) ──────────────────────────
exports.expireSession = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const io = getIo(req);
    const userId = req.user.id;

    const session = await RideSession.findById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!isParticipant(session, userId)) {
      return res.status(403).json({ error: "Forbidden" });
    }
    if (session.status !== "accepted" && session.status !== "chatting") {
      return res.json({ message: "Session already closed", session });
    }

    session.status = "expired";
    await session.save();

    if (io) {
      emitToSession(io, sessionId, "ride:session_expired", { sessionId });
      participantIds(session).forEach((uid) => {
        if (uid !== String(userId)) emitToUser(io, uid, "ride:session_expired", { sessionId });
      });
    }

    res.json({ message: "Session expired", session: session.toObject() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

// ─── Check and expire sessions that are idle > 5 min ──────────────────────
async function expireIdleSessions(io) {
  const cutoff = new Date(Date.now() - CHAT_IDLE_EXPIRY_MS);
  const idle = await RideSession.find({
    status: { $in: ["accepted", "chatting"] },
    lastMessageAt: { $ne: null, $lt: cutoff },
  });
  for (const session of idle) {
    session.status = "expired";
    await session.save();
    if (io) {
      emitToSession(io, session._id, "ride:session_expired", { sessionId: session._id });
      participantIds(session).forEach((uid) => {
        emitToUser(io, uid, "ride:session_expired", { sessionId: session._id });
      });
    }
  }
}

exports.expireIdleSessions = expireIdleSessions;
exports.CHAT_IDLE_EXPIRY_MS = CHAT_IDLE_EXPIRY_MS;
