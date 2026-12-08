// routes/sharedRide.routes.js
const express = require("express");
const router = express.Router();
const { protect } = require("../middleware/authMiddleware");

const {
  createRideRequest,
  getMyRideRequest,
  getNearbyRequests,
  getLiveClusters,
  cancelRideRequest,
  cancelStaleRequest,
  confirmMatch,
  sendRideInvitation,
  acceptSharedInvitation,
  rejectSharedInvitation,
  getPendingInvitations,
  getNearbyDrivers,
  getDriverSharedOffers,
  batchDispatchDrivers,
} = require("../controllers/sharedRide.controller");

const {
  geocodeCommonSpot,
  bookSharedRide,
} = require("../controllers/bookAndGeocode.controller");

const {
  acceptRequest,
  rejectRequest,
  getMySessions,
  getSession,
  getMessages,
  sendMessage,
  markMessagesRead,
  getPickupRecommendation,
  proposePickup,
  acceptPickup,
  rejectPickup,
  confirmRide,
  expireSession,
  cancelSession,
  completeSession,
  proposeTime,
  acceptProposedTime,
  rejectProposedTime,
  setFinalTime,
  acceptFinalTime,
  rejectFinalTime,
  findDriverForSession,
  driverAcceptOffer,
  driverRejectOffer,
  driverStartSharedRide,
} = require("../controllers/rideSession.controller");

router.post("/request", protect, createRideRequest);
router.post("/invite", protect, sendRideInvitation);
router.get("/invitations", protect, getPendingInvitations);
router.post("/invitation/:id/accept", protect, acceptSharedInvitation);
router.post("/invitation/:id/reject", protect, rejectSharedInvitation);
router.get("/my-request", protect, getMyRideRequest);
router.get("/nearby", protect, getNearbyRequests);
router.get("/clusters", protect, getLiveClusters);
router.get("/drivers/nearby", protect, getNearbyDrivers);
router.get("/driver/offers", protect, getDriverSharedOffers);
router.post("/dispatch-batch", protect, batchDispatchDrivers);
router.delete("/cancel", protect, cancelRideRequest);
router.delete("/cancel-stale", protect, cancelStaleRequest);
router.post("/confirm", protect, confirmMatch);
router.get("/geocode", protect, geocodeCommonSpot);
router.post("/book", protect, bookSharedRide);

router.post("/accept-request", protect, acceptRequest);
router.post("/reject-request", protect, rejectRequest);
router.get("/sessions", protect, getMySessions);
router.get("/session/:sessionId", protect, getSession);
router.get("/session/:sessionId/messages", protect, getMessages);
router.post("/session/:sessionId/message", protect, sendMessage);
router.post("/session/:sessionId/read", protect, markMessagesRead);
router.get("/session/:sessionId/pickup-recommendation", protect, getPickupRecommendation);
router.post("/session/:sessionId/propose-pickup", protect, proposePickup);
router.post("/session/:sessionId/accept-pickup", protect, acceptPickup);
router.post("/session/:sessionId/reject-pickup", protect, rejectPickup);
router.post("/session/:sessionId/confirm", protect, confirmRide);
router.post("/session/:sessionId/expire", protect, expireSession);
router.post("/session/:sessionId/cancel", protect, cancelSession);
router.post("/session/:sessionId/complete", protect, completeSession);
router.post("/session/:sessionId/propose-time", protect, proposeTime);
router.post("/session/:sessionId/accept-time", protect, acceptProposedTime);
router.post("/session/:sessionId/reject-time", protect, rejectProposedTime);
router.post("/session/:sessionId/set-final-time", protect, setFinalTime);
router.post("/session/:sessionId/accept-final-time", protect, acceptFinalTime);
router.post("/session/:sessionId/reject-final-time", protect, rejectFinalTime);
router.post("/session/:sessionId/find-driver", protect, findDriverForSession);
router.post("/session/:sessionId/driver/accept", protect, driverAcceptOffer);
router.post("/session/:sessionId/driver/reject", protect, driverRejectOffer);
router.post("/session/:sessionId/driver/start", protect, driverStartSharedRide);

module.exports = router;
