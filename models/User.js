const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
    },
    phone: {
      type: String,
      required: true,
    },
    password: {
      type: String,
      required: true,
    },
    role: {
      type: String,
      enum: ["admin", "user"],
      default: "user",
      required: true,
    },
    gender: {
      type: String,
      enum: ["Male", "Female", "Other"],
      default: null,
    },
    womenOnlyPreference: { type: Boolean, default: false },
    safetyContacts: [
      {
        name: { type: String, required: true },
        relationship: { type: String, default: "Contact" },
        phone: { type: String, required: true },
        email: { type: String, default: "" },
      },
    ],
    // Concession application
    concessionCategory: {
      type: String,
      enum: ["Student", "Corporate", "Less Privileged"],
      default: null,
    },
    concessionDocuments: {
      studentId: { type: String, default: null },
      corporateId: { type: String, default: null },
      aadhaarCard: { type: String, default: null },
      rationCard: { type: String, default: null },
    },
    concessionApproved: { type: Boolean, default: false },
    concessionRejected: { type: Boolean, default: false },
    // Driver registration
    isDriver: { type: Boolean, default: false },
    driverApproved: { type: Boolean, default: false },
    driverRejected: { type: Boolean, default: false },
    vehicleType: { type: String, enum: ["Auto", "Car", "Cab", "Sedan", "Go Sedan"], default: null },
    vehicleCapacity: { type: Number, default: 3 },
    vehicleNumber: { type: String, default: null },
    licenseNumber: { type: String, default: null },
    driverRating: { type: Number, default: 4.7, min: 1, max: 5 },
    driverRatingCount: { type: Number, default: 10 },
    driverDocuments: {
      rc: { type: String, default: null },
      insurance: { type: String, default: null },
    },
    driverAvailability: {
      type: String,
      enum: ["offline", "available", "busy", "on_ride"],
      default: "offline",
    },
    lastLocation: {
      type: {
        type: String,
        enum: ["Point"],
        default: "Point",
      },
      coordinates: {
        type: [Number],
        default: [0, 0],
      },
    },
    lastLocationUpdatedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

userSchema.index({ lastLocation: "2dsphere" });
userSchema.index({ isDriver: 1, driverApproved: 1, driverAvailability: 1 });

module.exports = mongoose.model("User", userSchema);
