const crypto = require("crypto");
const axios = require("axios");
const Donation = require("../models/Donation");

function buildReceipt(donation) {
  return {
    id: donation._id,
    donorName: donation.donorName,
    donorEmail: donation.donorEmail || "",
    amount: donation.amount,
    date: donation.date,
    transactionId: donation.transactionId,
    razorpayOrderId: donation.razorpayOrderId || "",
    razorpayPaymentId: donation.razorpayPaymentId || donation.transactionId,
    paymentMethod: donation.paymentMethod || "UPI / Razorpay Test",
    receiptNumber: donation.receiptNumber || `RCPT-${String(donation._id).slice(-6).toUpperCase()}`,
    status: donation.status || "paid",
  };
}

exports.createRazorpayOrder = async (req, res) => {
  try {
    const { donorName, amount } = req.body;
    const amt = Number(amount);
    if (!donorName || !String(donorName).trim() || !amt || amt < 1) {
      return res.status(400).json({ message: "Donor name and valid amount (min ₹1) are required" });
    }

    const receiptNumber = `MS_${Date.now()}`;
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;

    if (keyId && keySecret) {
      const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
      const rzpRes = await axios.post(
        "https://api.razorpay.com/v1/orders",
        {
          amount: Math.round(amt * 100),
          currency: "INR",
          receipt: receiptNumber,
          notes: { donorName: String(donorName).trim(), purpose: "MetroSetu Concession Fund" },
        },
        { headers: { Authorization: `Basic ${auth}` } }
      );

      return res.json({
        mode: "razorpay",
        keyId,
        order: rzpRes.data,
        receiptNumber,
      });
    }

    return res.json({
      mode: "test_checkout",
      keyId: "rzp_test_metrosetu_demo",
      order: {
        id: `order_test_${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
        amount: Math.round(amt * 100),
        currency: "INR",
        receipt: receiptNumber,
      },
      receiptNumber,
    });
  } catch (error) {
    console.error("createRazorpayOrder:", error.response?.data || error.message);
    res.status(500).json({ message: "Unable to initialize Razorpay order" });
  }
};

exports.verifyRazorpayPayment = async (req, res) => {
  try {
    const {
      donorName,
      donorEmail,
      amount,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      paymentMethod,
      receiptNumber,
      mode,
    } = req.body || {};

    const amt = Number(amount);
    if (!donorName || !String(donorName).trim() || !amt || amt < 1) {
      return res.status(400).json({ message: "Donor name and valid amount are required" });
    }

    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (mode === "razorpay" && keySecret) {
      const expectedSig = crypto
        .createHmac("sha256", keySecret)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest("hex");
      if (expectedSig !== razorpay_signature) {
        return res.status(400).json({ message: "Invalid Razorpay payment signature" });
      }
    }

    const paymentId = razorpay_payment_id || `pay_test_${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    const orderId = razorpay_order_id || `order_test_${Date.now()}`;

    const donation = await Donation.create({
      donorName: String(donorName).trim(),
      donorEmail: String(donorEmail || "").trim(),
      amount: amt,
      transactionId: paymentId,
      razorpayOrderId: orderId,
      razorpayPaymentId: paymentId,
      paymentMethod: paymentMethod || "UPI (Razorpay Test)",
      paymentGateway: mode === "razorpay" ? "razorpay" : "razorpay_test",
      receiptNumber: receiptNumber || `MS-${Date.now().toString().slice(-6)}`,
      status: "paid",
      date: new Date(),
    });

    const io = req.app.get("io");
    if (io) io.to("admin").emit("donation:created", donation);

    res.status(201).json({
      message: "Donation verified and recorded",
      receipt: buildReceipt(donation),
    });
  } catch (error) {
    console.error("verifyRazorpayPayment:", error.message);
    res.status(500).json({ message: "Payment verification failed" });
  }
};

exports.createDonation = async (req, res) => {
  try {
    const { donorName, donorEmail, amount } = req.body;
    if (!donorName || !amount || amount < 1) {
      return res.status(400).json({ message: "Donor name and valid amount are required" });
    }
    const transactionId = `TXN${Date.now()}${Math.random().toString(36).slice(2, 10)}`;
    const donation = await Donation.create({
      donorName: String(donorName).trim(),
      donorEmail: String(donorEmail || "").trim(),
      amount: Number(amount),
      transactionId,
      receiptNumber: `MS-${Date.now().toString().slice(-6)}`,
      date: new Date(),
    });
    const io = req.app.get("io");
    if (io) io.to("admin").emit("donation:created", donation);
    res.status(201).json({
      message: "Donation recorded",
      receipt: buildReceipt(donation),
    });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.getAllDonations = async (req, res) => {
  try {
    const donations = await Donation.find().sort({ date: -1 }).lean();
    const total = donations.reduce((sum, d) => sum + d.amount, 0);
    res.json({ donations, total });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};
