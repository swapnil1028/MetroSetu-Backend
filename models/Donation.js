const mongoose = require("mongoose");

const donationSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    donorName: { type: String, required: true },
    donorEmail: { type: String, default: "" },
    amount: { type: Number, required: true, min: 1 },
    transactionId: { type: String, required: true, unique: true },
    razorpayOrderId: { type: String, default: "" },
    razorpayPaymentId: { type: String, default: "" },
    paymentMethod: { type: String, default: "UPI / Test" },
    paymentGateway: { type: String, default: "razorpay_test" },
    receiptNumber: { type: String, default: "" },
    status: { type: String, enum: ["paid", "pending", "failed"], default: "paid" },
    date: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

module.exports = mongoose.model("Donation", donationSchema);
