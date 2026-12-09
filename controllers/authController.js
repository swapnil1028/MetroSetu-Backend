const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const User = require("../models/User");
const SOSAlert = require("../models/SOSAlert");

function serializeUser(user) {
  const role = user.role === "admin" ? "admin" : "user";
  return {
    id: String(user._id),
    _id: user._id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role,
    isAdmin: role === "admin",
    gender: user.gender || null,
    concessionCategory: user.concessionCategory || null,
    concessionApproved: !!user.concessionApproved,
    concessionRejected: !!user.concessionRejected,
    isDriver: !!user.isDriver,
    driverApproved: !!user.driverApproved,
    driverRejected: !!user.driverRejected,
    vehicleType: user.vehicleType || null,
    driverAvailability: user.driverAvailability || "offline",
    safetyContacts: user.safetyContacts || [],
  };
}

function signAuthToken(user) {
  const role = user.role === "admin" ? "admin" : "user";
  return jwt.sign(
    { id: String(user._id), role },
    process.env.JWT_SECRET,
    { expiresIn: "7d" }
  );
}

async function verifyAdminDocAccess(req) {
  const token = req.query.token || (req.headers.authorization && req.headers.authorization.split(" ")[1]);
  if (!token) return { status: 401, message: "Not authorized" };
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return { status: 401, message: "Not authorized" };
  }
  if (!decoded?.id || !mongoose.Types.ObjectId.isValid(decoded.id)) {
    return { status: 401, message: "Not authorized" };
  }
  const dbUser = await User.findById(decoded.id).select("role").lean();
  if (!dbUser) return { status: 401, message: "Not authorized" };
  if (dbUser.role !== "admin") return { status: 403, message: "Admin access required" };
  return { user: dbUser };
}

// ================= SIGNUP =================
exports.signup = async (req, res) => {
  try {
    const { name, email, phone, password, gender, role, isAdmin } = req.body;

    if ((role && role !== "user") || isAdmin === true) {
      return res.status(403).json({ message: "Cannot assign admin role during registration" });
    }

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ message: "User already exists" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const newUser = await User.create({
      name,
      email,
      phone,
      password: hashedPassword,
      gender: gender || null,
      role: "user",
    });

    res.status(201).json({
      message: "User registered successfully",
      user: {
        id: newUser._id,
        name: newUser.name,
        email: newUser.email,
        role: newUser.role,
      },
    });
  } catch (error) {
    console.error("Signup error:", error);
    res.status(500).json({ message: error.message || "Server Error" });
  }
};

// ================= CONCESSION SIGNUP =================
exports.concessionSignup = async (req, res) => {
  try {
    const { name, email, phone, password, gender, concessionCategory, role, isAdmin } = req.body;
    if ((role && role !== "user") || isAdmin === true) {
      return res.status(403).json({ message: "Cannot assign admin role during registration" });
    }
    const files = req.files || {};

    if (!name || !email || !phone || !password || !gender || !concessionCategory) {
      return res.status(400).json({ message: "All fields are required" });
    }

    const validCategories = ["Student", "Corporate", "Less Privileged"];
    if (!validCategories.includes(concessionCategory)) {
      return res.status(400).json({ message: "Invalid concession category" });
    }

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ message: "User already exists" });
    }

    const concessionDocuments = {};
    if (concessionCategory === "Student") {
      if (!files.studentId || !files.studentId[0]) {
        return res.status(400).json({ message: "Student ID document is required" });
      }
      concessionDocuments.studentId = files.studentId[0].path;
    } else if (concessionCategory === "Corporate") {
      if (!files.corporateId || !files.corporateId[0]) {
        return res.status(400).json({ message: "Corporate ID document is required" });
      }
      concessionDocuments.corporateId = files.corporateId[0].path;
    } else if (concessionCategory === "Less Privileged") {
      if (!files.aadhaarCard || !files.aadhaarCard[0]) {
        return res.status(400).json({ message: "Aadhaar Card is required" });
      }
      if (!files.rationCard || !files.rationCard[0]) {
        return res.status(400).json({ message: "Ration Card is required" });
      }
      concessionDocuments.aadhaarCard = files.aadhaarCard[0].path;
      concessionDocuments.rationCard = files.rationCard[0].path;
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const newUser = await User.create({
      name,
      email,
      phone,
      password: hashedPassword,
      gender,
      role: "user",
      concessionCategory,
      concessionDocuments,
    });

    res.status(201).json({
      message: "Concession application submitted successfully",
      user: {
        id: newUser._id,
        name: newUser.name,
        email: newUser.email,
        role: newUser.role,
        concessionCategory: newUser.concessionCategory,
      },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: error.message || "Server Error" });
  }
};

// ================= LOGIN (unified for Admin and Normal User) =================
exports.login = async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ message: "Email and password are required" });
    }

    const user = await User.findOne({ email: String(email).trim() });
    if (!user) {
      return res.status(400).json({ message: "User not found" });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: "Invalid credentials" });
    }

    const token = signAuthToken(user);

    res.json({
      token,
      user: serializeUser(user),
    });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

// ================= ADMIN LOGIN (DB-backed & bcrypt-verified) =================
exports.adminLogin = async (req, res) => {
  try {
    const loginEmail = String(req.body.email || req.body.username || "").trim();
    const { password } = req.body;
    if (!loginEmail || !password) {
      return res.status(400).json({ message: "Email and password are required" });
    }

    const user = await User.findOne({ email: loginEmail });
    if (!user) {
      return res.status(400).json({ message: "Invalid admin credentials" });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: "Invalid admin credentials" });
    }

    if (user.role !== "admin") {
      return res.status(403).json({ message: "Admin access required" });
    }

    const token = signAuthToken(user);
    res.json({
      token,
      user: serializeUser(user),
    });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

// ================= CONCESSION APPLICANTS (admin) =================
exports.getConcessionApplicants = async (req, res) => {
  try {
    const applicants = await User.find({
      concessionCategory: { $exists: true, $ne: null },
      concessionApproved: { $ne: true },
      concessionRejected: { $ne: true }
    })
      .select("name email phone concessionCategory concessionDocuments createdAt")
      .lean();
    res.json(applicants);
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

// ================= APPROVE / REJECT CONCESSION =================
exports.approveConcession = async (req, res) => {
  try {
    const { userId } = req.params;
    const user = await User.findByIdAndUpdate(
      userId,
      { concessionApproved: true, concessionRejected: false },
      { new: true }
    );
    if (!user) return res.status(404).json({ message: "User not found" });
    const io = req.app.get("io");
    if (io) io.to(`user:${user._id}`).emit("concession:approved", { message: "You are now a Concession User." });
    res.json({ message: "Concession approved", user });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.rejectConcession = async (req, res) => {
  try {
    const { userId } = req.params;
    const user = await User.findByIdAndUpdate(
      userId,
      { concessionRejected: true, concessionApproved: false },
      { new: true }
    );
    if (!user) return res.status(404).json({ message: "User not found" });
    res.json({ message: "Concession rejected", user });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

// Serve concession document (admin only; verified against database role)
exports.serveConcessionDocument = async (req, res) => {
  try {
    const auth = await verifyAdminDocAccess(req);
    if (auth.status) return res.status(auth.status).json({ message: auth.message });

    const path = require("path");
    const fs = require("fs");
    const { userId, docType } = req.params;
    const validTypes = ["studentId", "corporateId", "aadhaarCard", "rationCard"];
    if (!validTypes.includes(docType)) return res.status(400).json({ message: "Invalid doc type" });
    const user = await User.findById(userId).select("concessionDocuments").lean();
    if (!user || !user.concessionDocuments || !user.concessionDocuments[docType]) {
      return res.status(404).json({ message: "Document not found" });
    }
    const stored = user.concessionDocuments[docType];
    const filePath = path.isAbsolute(stored) ? stored : path.join(__dirname, "..", stored);
    if (!fs.existsSync(filePath)) return res.status(404).json({ message: "File not found" });
    res.sendFile(path.resolve(filePath));
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

// ================= DRIVER REGISTRATION =================
exports.driverSignup = async (req, res) => {
  try {
    const { name, email, phone, password, gender, vehicleType, vehicleNumber, licenseNumber, role, isAdmin } = req.body;
    if ((role && role !== "user") || isAdmin === true) {
      return res.status(403).json({ message: "Cannot assign admin role during registration" });
    }
    const files = req.files || {};

    if (!name || !email || !phone || !password || !gender || !vehicleType || !vehicleNumber || !licenseNumber) {
      return res.status(400).json({ message: "All fields including vehicle and license are required" });
    }

    const validVehicleTypes = ["Auto", "Car", "Cab", "Sedan", "Go Sedan"];
    if (!validVehicleTypes.includes(vehicleType)) {
      return res.status(400).json({ message: "Invalid vehicle type" });
    }

    if (!files.rc || !files.rc[0]) return res.status(400).json({ message: "RC document is required" });
    if (!files.insurance || !files.insurance[0]) return res.status(400).json({ message: "Insurance document is required" });

    const existingUser = await User.findOne({ email });
    if (existingUser) return res.status(400).json({ message: "User already exists with this email" });

    const hashedPassword = await bcrypt.hash(password, 10);
    const vehicleCapacity = vehicleType === "Auto" ? 3 : 4;
    const newUser = await User.create({
      name,
      email,
      phone,
      password: hashedPassword,
      gender,
      role: "user",
      isDriver: true,
      driverApproved: false,
      vehicleType,
      vehicleCapacity,
      vehicleNumber,
      licenseNumber,
      driverDocuments: {
        rc: files.rc[0].path,
        insurance: files.insurance[0].path,
      },
    });

    const io = req.app.get("io");
    if (io) io.to("admin").emit("driver:submitted", { userId: newUser._id });

    res.status(201).json({
      message: "Driver registration submitted. Admin approval required before you can accept rides.",
      user: { id: newUser._id, name: newUser.name, email: newUser.email, role: newUser.role },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: error.message || "Server Error" });
  }
};

// ================= DRIVER APPLICANTS (admin) =================
exports.getDriverApplicants = async (req, res) => {
  try {
    const applicants = await User.find({
      isDriver: true,
      driverApproved: { $ne: true },
      driverRejected: { $ne: true },
    })
      .select("name email phone gender vehicleType vehicleNumber licenseNumber driverDocuments createdAt")
      .lean();
    res.json(applicants);
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.approveDriver = async (req, res) => {
  try {
    const { userId } = req.params;
    const user = await User.findByIdAndUpdate(
      userId,
      { driverApproved: true, driverRejected: false },
      { new: true }
    );
    if (!user) return res.status(404).json({ message: "User not found" });
    const io = req.app.get("io");
    if (io) io.to(`user:${user._id}`).emit("driver:approved", { message: "You are now an approved driver. You can accept rides." });
    res.json({ message: "Driver approved", user });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.rejectDriver = async (req, res) => {
  try {
    const { userId } = req.params;
    const user = await User.findByIdAndUpdate(
      userId,
      { driverRejected: true, driverApproved: false },
      { new: true }
    );
    if (!user) return res.status(404).json({ message: "User not found" });
    res.json({ message: "Driver rejected", user });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.serveDriverDocument = async (req, res) => {
  try {
    const auth = await verifyAdminDocAccess(req);
    if (auth.status) return res.status(auth.status).json({ message: auth.message });

    const path = require("path");
    const fs = require("fs");
    const { userId, docType } = req.params;
    if (!["rc", "insurance"].includes(docType)) return res.status(400).json({ message: "Invalid doc type" });
    const user = await User.findById(userId).select("driverDocuments").lean();
    if (!user || !user.driverDocuments || !user.driverDocuments[docType]) {
      return res.status(404).json({ message: "Document not found" });
    }
    const stored = user.driverDocuments[docType];
    const filePath = path.isAbsolute(stored) ? stored : path.join(__dirname, "..", stored);
    if (!fs.existsSync(filePath)) return res.status(404).json({ message: "File not found" });
    res.sendFile(path.resolve(filePath));
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

// ================= ADMIN HISTORY =================
exports.getAdminHistory = async (req, res) => {
  try {
    const Donation = require("../models/Donation");
    const AdminWallet = require("../models/AdminWallet");
    const [donations, concessionHistory, driverHistory, wallet] = await Promise.all([
      Donation.find().sort({ date: -1 }).lean(),
      User.find({
        concessionCategory: { $exists: true, $ne: null },
        $or: [{ concessionApproved: true }, { concessionRejected: true }],
      }).select("name email concessionCategory concessionApproved concessionRejected updatedAt").sort({ updatedAt: -1 }).lean(),
      User.find({
        isDriver: true,
        $or: [{ driverApproved: true }, { driverRejected: true }],
      }).select("name email vehicleType vehicleNumber licenseNumber driverApproved driverRejected updatedAt").sort({ updatedAt: -1 }).lean(),
      AdminWallet.getOrCreate().then((w) => w.toObject?.() || w),
    ]);
    const totalDonations = donations.reduce((sum, d) => sum + d.amount, 0);
    res.json({
      donations: { list: donations, total: totalDonations },
      concessionHistory,
      driverHistory,
      wallet: {
        totalCommission: wallet?.totalCommission ?? 0,
        totalConcessionDeduction: wallet?.totalConcessionDeduction ?? 0,
        totalDonations,
        adminWalletBalance: totalDonations - (wallet?.totalConcessionDeduction ?? 0),
      },
    });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

// ================= ADMIN SOS ALERTS =================
exports.getSOSAlerts = async (req, res) => {
  try {
    const alerts = await SOSAlert.find().sort({ createdAt: -1 }).limit(50).lean();
    res.json(alerts);
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.updateSOSAlertStatus = async (req, res) => {
  try {
    const { alertId } = req.params;
    const { status } = req.body || {};
    if (!mongoose.Types.ObjectId.isValid(alertId)) {
      return res.status(400).json({ message: "Invalid SOS alert ID" });
    }
    if (!["active", "acknowledged", "resolved"].includes(status)) {
      return res.status(400).json({ message: "Invalid status" });
    }

    const updated = await SOSAlert.findByIdAndUpdate(
      alertId,
      { $set: { status } },
      { new: true }
    ).lean();

    if (!updated) {
      return res.status(404).json({ message: "SOS alert not found" });
    }

    const io = req.app.get("io");
    if (io) {
      io.to("admin").emit("sos:updated", { alertId: String(updated._id), status: updated.status });
    }

    res.json({ message: `SOS marked as ${status}`, alert: updated });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.triggerStandaloneSOS = async (req, res) => {
  try {
    if (String(req.user.id) === "admin" || !mongoose.Types.ObjectId.isValid(req.user.id)) {
      return res.status(403).json({ message: "Rider account required to send SOS" });
    }

    const user = await User.findById(req.user.id).select("name email phone gender safetyContacts").lean();
    if (!user) return res.status(404).json({ message: "User not found" });

    const { lat: rawLat, lng: rawLng, accuracy, sessionId } = req.body || {};
    const { notifyEmergencyContacts } = require("../services/emergencyNotificationService");

    let sharedSession = null;
    if (sessionId && mongoose.Types.ObjectId.isValid(sessionId)) {
      const RideSession = require("../models/RideSession");
      sharedSession = await RideSession.findById(sessionId).lean();
    }

    const bodyLat = Number(rawLat);
    const bodyLng = Number(rawLng);
    const hasLiveCoords = Number.isFinite(bodyLat) && Number.isFinite(bodyLng);
    const fallbackLat = sharedSession?.finalPickupPoint?.lat ?? sharedSession?.commonSpot?.lat ?? null;
    const fallbackLng = sharedSession?.finalPickupPoint?.lng ?? sharedSession?.commonSpot?.lng ?? null;
    const lat = hasLiveCoords ? bodyLat : fallbackLat;
    const lng = hasLiveCoords ? bodyLng : fallbackLng;
    const mapsUrl = lat != null && lng != null ? `https://www.google.com/maps?q=${lat},${lng}` : "";

    const sosLocation = {
      lat,
      lng,
      accuracy: Number.isFinite(Number(accuracy)) ? Math.round(Number(accuracy)) : null,
      mapsUrl,
      source: hasLiveCoords ? "live_gps" : "ride_pickup_fallback",
    };

    const driverObj = sharedSession?.driverAssignment?.driverId
      ? {
          name: sharedSession.driverAssignment.driverName || "Assigned Driver",
          phone: sharedSession.driverAssignment.driverPhone || "N/A",
        }
      : { name: "N/A (Safety Center SOS)", phone: "—" };

    const rideObj = sharedSession
      ? {
          vehicleType: sharedSession.driverAssignment?.vehicleType || "Shared Auto",
          pickupAddress: sharedSession.finalPickupPoint?.name || sharedSession.commonSpot?.name || "Shared Pickup",
          dropAddress: sharedSession.destinationName || sharedSession.destination?.name || "Metro Station",
          offeredPrice: sharedSession.estimatedFare || 0,
        }
      : {
          vehicleType: "Safety Center",
          pickupAddress: mapsUrl ? `Live GPS (${lat?.toFixed(4)}, ${lng?.toFixed(4)})` : "Safety Center",
          dropAddress: "Emergency Assistance",
          offeredPrice: 0,
        };

    const { results: contactNotifications, plainText } = await notifyEmergencyContacts({
      user,
      driver: driverObj,
      ride: rideObj,
      location: sosLocation,
    });

    const alert = await SOSAlert.create({
      sharedSession: sharedSession?._id || undefined,
      rideType: sharedSession ? "shared" : "standalone",
      user: user._id,
      driver: sharedSession?.driverAssignment?.driverId || undefined,
      userSnapshot: {
        name: user.name,
        email: user.email,
        phone: user.phone,
        gender: user.gender,
      },
      driverSnapshot: driverObj,
      rideSnapshot: {
        pickupAddress: rideObj.pickupAddress,
        dropAddress: rideObj.dropAddress,
        pickupLat: lat,
        pickupLng: lng,
        offeredPrice: rideObj.offeredPrice,
        vehicleType: rideObj.vehicleType,
      },
      sosLocation,
      contactNotifications,
    });

    const io = req.app.get("io");
    if (io) {
      io.to("admin").emit("sos:alert", {
        alertId: alert._id,
        rideType: alert.rideType,
        user: alert.userSnapshot,
        driver: alert.driverSnapshot,
        ride: alert.rideSnapshot,
        sosLocation: alert.sosLocation,
        contactNotifications: alert.contactNotifications,
        createdAt: alert.createdAt,
      });
    }

    res.status(201).json({
      message: "SOS sent to admin and emergency contacts notified.",
      alertId: alert._id,
      location: sosLocation,
      contactNotifications,
      whatsappShareText: plainText,
    });
  } catch (error) {
    console.error("Standalone SOS error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// ================= ADMIN USER & ROLE MANAGEMENT =================
exports.getAllUsers = async (req, res) => {
  try {
    const users = await User.find()
      .select("-password")
      .sort({ createdAt: -1 })
      .lean();
    res.json(users.map(serializeUser));
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.updateUserRole = async (req, res) => {
  try {
    const { userId } = req.params;
    const { role } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }

    if (!["admin", "user"].includes(role)) {
      return res.status(400).json({ message: "Role must be 'admin' or 'user'" });
    }

    if (String(userId) === String(req.user.id)) {
      return res.status(400).json({ message: "You cannot change your own role" });
    }

    const updated = await User.findByIdAndUpdate(
      userId,
      { role },
      { new: true, runValidators: true }
    )
      .select("-password")
      .lean();

    if (!updated) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({
      message: `User role updated to ${updated.role}`,
      user: serializeUser(updated),
    });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.deleteUser = async (req, res) => {
  try {
    const { userId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }

    if (String(userId) === String(req.user.id)) {
      return res.status(400).json({ message: "You cannot delete your own account" });
    }

    const deleted = await User.findByIdAndDelete(userId).select("-password").lean();
    if (!deleted) {
      return res.status(404).json({ message: "User not found" });
    }

    // Clean up pending ride requests created by the deleted user
    try {
      const RideRequest = require("../models/RideRequest");
      await RideRequest.deleteMany({ user: userId });
    } catch {
      // Ignore cleanup errors if model is unused
    }

    res.json({
      message: `User "${deleted.name}" deleted successfully`,
      deletedUserId: String(deleted._id),
    });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.me = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("-password").lean();
    if (!user) return res.status(404).json({ message: "User not found" });
    res.json({ user: serializeUser(user) });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.updateDriverStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const valid = ["offline", "available", "busy", "on_ride"];
    if (!valid.includes(status)) {
      return res.status(400).json({ message: "Invalid driver status" });
    }

    const user = await User.findById(req.user.id);
    if (!user || !user.isDriver || !user.driverApproved) {
      return res.status(403).json({ message: "Approved drivers only" });
    }

    user.driverAvailability = status;
    await user.save();

    const io = req.app.get("io");
    if (io) {
      io.to(`user:${user._id}`).emit("driver:status_changed", { status });
    }

    res.json({ message: "Driver status updated", status });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.updateDriverLocation = async (req, res) => {
  try {
    const { lat, lng } = req.body;
    const user = await User.findById(req.user.id);
    if (!user || !user.isDriver || !user.driverApproved) {
      return res.status(403).json({ message: "Approved drivers only" });
    }
    if (lat == null || lng == null) {
      return res.status(400).json({ message: "lat and lng are required" });
    }

    user.lastLocation = {
      type: "Point",
      coordinates: [Number(lng), Number(lat)],
    };
    user.lastLocationUpdatedAt = new Date();
    if (user.driverAvailability !== "offline") {
      user.driverAvailability = user.driverAvailability || "available";
    }
    await user.save();

    res.json({ message: "Driver location updated", location: user.lastLocation });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.updateSafetyContacts = async (req, res) => {
  try {
    const raw = Array.isArray(req.body?.safetyContacts) ? req.body.safetyContacts : [];
    const cleaned = raw
      .map((c) => ({
        name: String(c?.name || "").trim(),
        relationship: String(c?.relationship || "Contact").trim() || "Contact",
        phone: String(c?.phone || "").trim(),
        email: String(c?.email || "").trim(),
      }))
      .filter((c) => c.name && c.phone)
      .slice(0, 5);

    const updated = await User.findByIdAndUpdate(
      req.user.id,
      { $set: { safetyContacts: cleaned } },
      { new: true, runValidators: true }
    )
      .select("-password")
      .lean();

    if (!updated) return res.status(404).json({ message: "User not found" });
    res.json({ message: "Safety contacts updated", user: serializeUser(updated) });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.getMyHistory = async (req, res) => {
  try {
    const PersonalRide = require("../models/PersonalRide");
    const RideSession = require("../models/RideSession");

    const [personalRides, sharedRides] = await Promise.all([
      PersonalRide.find({ user: req.user.id })
        .populate("driver", "name phone vehicleType vehicleNumber")
        .sort({ createdAt: -1 })
        .limit(30)
        .lean(),
      RideSession.find({ participants: req.user.id })
        .populate("participants", "name")
        .sort({ updatedAt: -1 })
        .limit(30)
        .lean(),
    ]);

    const completedShared = sharedRides.filter((s) => s.status === "completed").length;
    const completedPersonal = personalRides.filter((r) => r.status === "completed").length;
    const co2SavedKg = Number((completedShared * 0.45).toFixed(2));

    res.json({
      personalRides,
      sharedRides,
      stats: {
        totalPersonal: personalRides.length,
        totalShared: sharedRides.length,
        completedPersonal,
        completedShared,
        co2SavedKg,
      },
    });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

exports.getDriverEarnings = async (req, res) => {
  try {
    const driver = await User.findById(req.user.id).select("isDriver").lean();
    if (!driver || !driver.isDriver) {
      return res.status(403).json({ message: "Driver account required" });
    }

    const PersonalRide = require("../models/PersonalRide");
    const RideSession = require("../models/RideSession");
    const COMMISSION_RATE = 0.04;

    const [personalCompleted, sharedCompleted] = await Promise.all([
      PersonalRide.find({ driver: req.user.id, status: "completed" })
        .populate("user", "name")
        .sort({ updatedAt: -1 })
        .limit(50)
        .lean(),
      RideSession.find({ "driverAssignment.driverId": req.user.id, status: "completed" })
        .populate("participants", "name")
        .sort({ completedAt: -1, updatedAt: -1 })
        .limit(50)
        .lean(),
    ]);

    const personalTrips = personalCompleted.map((r) => {
      const full = r.fullPrice != null ? r.fullPrice : r.offeredPrice;
      const payout = Math.round(full * (1 - COMMISSION_RATE));
      return {
        id: String(r._id),
        type: "Personal Ride",
        commuterName: r.user?.name || "Commuter",
        pickup: r.pickupAddress || "Pickup",
        drop: r.dropAddress || "Drop",
        payout,
        date: r.updatedAt || r.createdAt,
      };
    });

    const sharedTrips = sharedCompleted.map((s) => ({
      id: String(s._id),
      type: "Shared Auto",
      commuterName: (s.participants || []).map((p) => p.name).filter(Boolean).join(", ") || "Group",
      pickup: s.finalPickupPoint?.name || s.commonSpot?.name || "Common Pickup",
      drop: s.destinationName || "Metro Station",
      payout: Number(s.estimatedFare || 60),
      date: s.completedAt || s.updatedAt || s.createdAt,
    }));

    const trips = [...personalTrips, ...sharedTrips].sort(
      (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
    );

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const sevenDaysAgo = now.getTime() - 7 * 24 * 60 * 60 * 1000;

    let todayTotal = 0;
    let weekTotal = 0;
    let allTimeTotal = 0;

    for (const t of trips) {
      const ts = new Date(t.date).getTime();
      allTimeTotal += t.payout;
      if (ts >= startOfToday) todayTotal += t.payout;
      if (ts >= sevenDaysAgo) weekTotal += t.payout;
    }

    res.json({
      totals: {
        today: todayTotal,
        week: weekTotal,
        allTime: allTimeTotal,
        tripCount: trips.length,
      },
      trips: trips.slice(0, 20),
    });
  } catch {
    res.status(500).json({ message: "Server Error" });
  }
};

