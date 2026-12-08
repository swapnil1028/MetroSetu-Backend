const jwt = require("jsonwebtoken");
const User = require("../models/User");

/**
 * Verify Bearer JWT and hydrate req.user from MongoDB so role changes
 * take effect immediately and client/JWT role claims are never trusted blindly.
 */
const protect = async (req, res, next) => {
  let token;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith("Bearer")
  ) {
    token = req.headers.authorization.split(" ")[1];
  }

  if (!token) {
    return res.status(401).json({ message: "No token provided" });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (!decoded?.id) {
      return res.status(401).json({ message: "Not authorized" });
    }

    const dbUser = await User.findById(decoded.id).select("-password").lean();
    if (!dbUser) {
      return res.status(401).json({ message: "Not authorized: user not found" });
    }

    const role = dbUser.role === "admin" ? "admin" : "user";
    req.user = {
      ...dbUser,
      id: String(dbUser._id),
      role,
      isAdmin: role === "admin",
    };
    return next();
  } catch {
    return res.status(401).json({ message: "Not authorized" });
  }
};

/**
 * Enforce admin access based strictly on the database user role attached by protect.
 */
const adminOnly = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ message: "Not authorized" });
  }
  if (req.user.role === "admin") {
    return next();
  }
  return res.status(403).json({ message: "Admin access required" });
};

module.exports = { protect, adminOnly };
