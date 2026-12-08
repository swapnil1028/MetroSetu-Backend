// models/RideSession.js
// Represents a shared ride session between two or more passengers.
// Supports chat, pickup/departure negotiation, dual/group confirmation,
// driver matching/assignment, and full session lifecycle.

const mongoose = require("mongoose");

const rideSessionSchema = new mongoose.Schema(
  {
    requesterRequestId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "RideRequest",
      required: true,
    },
    requesterUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    accepterUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    participants: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    confirmedParticipants: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    maxPassengers: { type: Number, default: 3 },
    destinationName: { type: String, default: "" },
    destinationLat: { type: Number, default: null },
    destinationLng: { type: Number, default: null },
    estimatedFare: { type: Number, default: null },
    pickupProposal: {
      lat: Number,
      lng: Number,
      name: String,
      address: String,
      score: { type: Number, default: null },
      explanation: { type: String, default: "" },
      proposedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      acceptedBy: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      rejectedBy: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      status: {
        type: String,
        enum: ["none", "pending", "accepted", "rejected"],
        default: "none",
      },
    },
    finalPickupPoint: {
      lat: Number,
      lng: Number,
      name: String,
      address: String,
      score: { type: Number, default: null },
      explanation: { type: String, default: "" },
    },
    pickupRecommendation: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    timeProposal: {
      departureTime: { type: Date, default: null },
      proposedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      acceptedBy: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      rejectedBy: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      status: {
        type: String,
        enum: ["none", "pending", "accepted", "rejected"],
        default: "none",
      },
    },
    finalDepartureTime: { type: Date, default: null },
    personalRideId: { type: mongoose.Schema.Types.ObjectId, ref: "PersonalRide", default: null },
    accepterRequestId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "RideRequest",
      default: null,
    },
    status: {
      type: String,
      enum: [
        "accepted",
        "chatting",
        "agreed",
        "both_confirmed",
        "driver_search",
        "driver_assigned",
        "ride_started",
        "completed",
        "cancelled",
        "rejected",
        "expired",
      ],
      default: "accepted",
    },
    // For dual confirmation: each user must press Confirm
    requesterConfirmed: { type: Boolean, default: false },
    accepterConfirmed: { type: Boolean, default: false },
    // Last message time — used for 5-minute idle expiry
    lastMessageAt: { type: Date, default: null },
    // Set when status becomes both_confirmed (for invite payload)
    groupId: { type: String, default: null },
    commonSpot: {
      lat: Number,
      lng: Number,
      name: String,
      address: String,
    },
    departureTime: { type: Date, default: null },
    // Time selection: both can propose; one sets "final" -> other gets confirmation
    proposedTime: { type: Date, default: null },
    proposedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    finalTime: { type: Date, default: null },
    finalTimeProposedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    finalTimeAccepted: { type: Boolean, default: false },
    driverAssignment: {
      status: {
        type: String,
        enum: ["unassigned", "pending_offer", "assigned", "no_drivers", "failed"],
        default: "unassigned",
      },
      driverId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      driverName: { type: String, default: "" },
      driverPhone: { type: String, default: "" },
      vehicleType: { type: String, default: "" },
      vehicleNumber: { type: String, default: "" },
      driverRating: { type: Number, default: null },
      currentOfferDriverId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      offeredDriverIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      rejectedDriverIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      offerExpiresAt: { type: Date, default: null },
      score: { type: Number, default: null },
      distanceKm: { type: Number, default: null },
      etaMinutes: { type: Number, default: null },
      explanation: { type: String, default: "" },
      assignedAt: { type: Date, default: null },
      otp: { type: String, default: null },
    },
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    cancelReason: { type: String, default: "" },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

rideSessionSchema.index({ requesterUserId: 1, status: 1 });
rideSessionSchema.index({ accepterUserId: 1, status: 1 });
rideSessionSchema.index({ requesterRequestId: 1 });
rideSessionSchema.index({ participants: 1, status: 1 });
rideSessionSchema.index({ lastMessageAt: 1 });
rideSessionSchema.index({ "driverAssignment.currentOfferDriverId": 1, "driverAssignment.status": 1 });
rideSessionSchema.index({ "driverAssignment.driverId": 1, status: 1 });

module.exports = mongoose.model("RideSession", rideSessionSchema);
