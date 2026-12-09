const mongoose = require("mongoose");

const sosAlertSchema = new mongoose.Schema(
  {
    ride: { type: mongoose.Schema.Types.ObjectId, ref: "PersonalRide", required: false },
    sharedSession: { type: mongoose.Schema.Types.ObjectId, ref: "RideSession", required: false },
    rideType: { type: String, enum: ["personal", "shared", "standalone"], default: "personal" },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    driver: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: false },
    // Snapshot for emergency handling (names, phones, addresses)
    userSnapshot: {
      name: String,
      email: String,
      phone: String,
      gender: String,
    },
    driverSnapshot: {
      name: String,
      phone: String,
    },
    rideSnapshot: {
      pickupAddress: String,
      dropAddress: String,
      pickupLat: Number,
      pickupLng: Number,
      dropLat: Number,
      dropLng: Number,
      offeredPrice: Number,
      vehicleType: String,
    },
    sosLocation: {
      lat: Number,
      lng: Number,
      accuracy: Number,
      mapsUrl: String,
      source: { type: String, default: "ride_pickup_fallback" },
    },
    contactNotifications: [
      {
        name: String,
        email: String,
        phone: String,
        emailSent: { type: Boolean, default: false },
        smsSent: { type: Boolean, default: false },
        status: String,
      },
    ],
    status: { type: String, enum: ["active", "acknowledged", "resolved"], default: "active" },
  },
  { timestamps: true }
);

module.exports = mongoose.model("SOSAlert", sosAlertSchema);
