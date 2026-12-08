// models/RideRequest.js
const mongoose = require("mongoose");

const rideRequestSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    sourceLocation: {
      type: {
        type: String,
        enum: ["Point"],
        default: "Point",
      },
      coordinates: {
        type: [Number],
        required: true,
      },
    },

    sourceLat: { type: Number, required: true },
    sourceLng: { type: Number, required: true },
    sourceAddress: { type: String, default: "" },

    destination: {
      destinationName: { type: String, default: "" },
      destinationLat: { type: Number, default: null },
      destinationLng: { type: Number, default: null },
      destinationAddress: { type: String, default: "" },
      metroName: { type: String, default: "" },
    },

    metroName: { type: String, default: "" },
    metroLat: { type: Number, default: null },
    metroLng: { type: Number, default: null },

    departureTime: { type: Date, required: true },

    commonSpot: {
      lat: Number,
      lng: Number,
      name: String,
      address: String,
    },

    status: {
      type: String,
      enum: [
        "waiting",
        "inviting",
        "partially_matched",
        "matched",
        "driver_search",
        "driver_assigned",
        "ride_started",
        "completed",
        "cancelled",
        "expired",
      ],
      default: "waiting",
    },

    requestType: {
      type: String,
      enum: ["shared_auto"],
      default: "shared_auto",
    },

    maxPassengers: { type: Number, default: 3 },
    currentPassengers: { type: Number, default: 1 },

    matchedUsers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    matchedWith: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    invitedUsers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    acceptedUsers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    rejectedUsers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    invitations: [
      {
        recipient: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        status: {
          type: String,
          enum: ["pending", "accepted", "rejected", "expired"],
          default: "pending",
        },
        approximateDistanceKm: { type: Number, default: null },
        invitedAt: { type: Date, default: Date.now },
        respondedAt: { type: Date, default: null },
      },
    ],
    invitationStatus: { type: String, default: "waiting" },
    matchedGroupId: { type: String, default: null },
    sessionId: { type: mongoose.Schema.Types.ObjectId, ref: "RideSession", default: null },
    personalRideId: { type: mongoose.Schema.Types.ObjectId, ref: "PersonalRide", default: null },
    expiresAt: { type: Date, default: null },
    estimatedFare: { type: Number, default: null },
    commonPickupPoint: { lat: Number, lng: Number, name: String, address: String },
    commonPickupPointName: { type: String, default: "" },
    womenOnly: { type: Boolean, default: false },

    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

rideRequestSchema.index({ sourceLocation: "2dsphere" });
rideRequestSchema.index({ status: 1, departureTime: 1 });
rideRequestSchema.index({ destination: 1 });
rideRequestSchema.index({ matchedGroupId: 1 });
rideRequestSchema.index({ user: 1, status: 1 });

module.exports = mongoose.model("RideRequest", rideRequestSchema);