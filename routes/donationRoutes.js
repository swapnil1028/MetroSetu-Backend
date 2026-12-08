const express = require("express");
const router = express.Router();
const {
  createDonation,
  getAllDonations,
  createRazorpayOrder,
  verifyRazorpayPayment,
} = require("../controllers/donationController");
const { protect, adminOnly } = require("../middleware/authMiddleware");

router.post("/create-order", createRazorpayOrder);
router.post("/verify-payment", verifyRazorpayPayment);
router.post("/", createDonation);
router.get("/", protect, adminOnly, getAllDonations);

module.exports = router;
