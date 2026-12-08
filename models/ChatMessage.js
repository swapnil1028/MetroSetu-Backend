// models/ChatMessage.js
const mongoose = require("mongoose");

const readReceiptSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    readAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const chatMessageSchema = new mongoose.Schema(
  {
    rideSession: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "RideSession",
      required: true,
    },
    sender: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    text: { type: String, required: true, trim: true },
    messageType: {
      type: String,
      enum: ["text", "system", "pickup_proposal", "time_proposal"],
      default: "text",
    },
    metadata: { type: mongoose.Schema.Types.Mixed, default: null },
    deliveredTo: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    readBy: [readReceiptSchema],
  },
  { timestamps: true }
);

chatMessageSchema.index({ rideSession: 1, createdAt: 1 });
chatMessageSchema.index({ rideSession: 1, "readBy.user": 1 });

module.exports = mongoose.model("ChatMessage", chatMessageSchema);
