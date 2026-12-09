const express = require("express");
const router = express.Router();
const {
  signup, login, concessionSignup, adminLogin,
  getConcessionApplicants, approveConcession, rejectConcession, serveConcessionDocument,
  driverSignup, getDriverApplicants, approveDriver, rejectDriver, serveDriverDocument,
  getAdminHistory, getSOSAlerts, updateSOSAlertStatus, triggerStandaloneSOS, getAllUsers, updateUserRole, deleteUser, me, updateDriverStatus, updateDriverLocation, updateSafetyContacts, getMyHistory, getDriverEarnings,
} = require("../controllers/authController");
const { concessionUpload, driverUpload } = require("../middleware/uploadMiddleware");
const { protect, adminOnly } = require("../middleware/authMiddleware");

router.post("/signup", signup);
router.post("/signup/concession", concessionUpload, concessionSignup);
router.post("/signup/driver", driverUpload, driverSignup);
router.get("/me", protect, me);
router.put("/safety-contacts", protect, updateSafetyContacts);
router.get("/my-history", protect, getMyHistory);
router.get("/driver/earnings", protect, getDriverEarnings);
router.post("/login", login);
router.post("/admin/login", adminLogin);
router.post("/driver/status", protect, updateDriverStatus);
router.post("/driver/location", protect, updateDriverLocation);
router.get("/concession/applicants", protect, adminOnly, getConcessionApplicants);
router.patch("/concession/:userId/approve", protect, adminOnly, approveConcession);
router.patch("/concession/:userId/reject", protect, adminOnly, rejectConcession);
router.get("/concession/document/:userId/:docType", serveConcessionDocument);
router.get("/driver/applicants", protect, adminOnly, getDriverApplicants);
router.patch("/driver/:userId/approve", protect, adminOnly, approveDriver);
router.patch("/driver/:userId/reject", protect, adminOnly, rejectDriver);
router.get("/driver/document/:userId/:docType", serveDriverDocument);
router.get("/admin/history", protect, adminOnly, getAdminHistory);
router.get("/admin/sos-alerts", protect, adminOnly, getSOSAlerts);
router.patch("/admin/sos-alerts/:alertId/status", protect, adminOnly, updateSOSAlertStatus);
router.post("/sos/emergency", protect, triggerStandaloneSOS);
router.get("/admin/users", protect, adminOnly, getAllUsers);
router.patch("/admin/users/:userId/role", protect, adminOnly, updateUserRole);
router.delete("/admin/users/:userId", protect, adminOnly, deleteUser);

module.exports = router;
