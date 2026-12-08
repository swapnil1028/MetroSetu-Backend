const path = require("path");
const bcrypt = require("bcryptjs");
const dotenv = require("dotenv");
const mongoose = require("mongoose");
const connectDB = require("../config/db");
const User = require("../models/User");

dotenv.config({ path: path.join(__dirname, "..", ".env") });

async function seedAdminUser({
  name = process.env.ADMIN_NAME || "MetroSetu Admin",
  email = process.env.ADMIN_EMAIL,
  phone = process.env.ADMIN_PHONE || "9999999999",
  password = process.env.ADMIN_PASSWORD,
} = {}) {
  if (!email || !password) {
    throw new Error("ADMIN_EMAIL and ADMIN_PASSWORD environment variables are required to seed an admin account.");
  }

  const normalizedEmail = String(email).trim();
  const hashedPassword = await bcrypt.hash(String(password), 10);

  let user = await User.findOne({ email: normalizedEmail });
  if (user) {
    user.name = name;
    user.phone = phone;
    user.password = hashedPassword;
    user.role = "admin";
    await user.save();
    return { action: "updated", user };
  }

  user = await User.create({
    name,
    email: normalizedEmail,
    phone,
    password: hashedPassword,
    role: "admin",
  });

  return { action: "created", user };
}

if (require.main === module) {
  (async () => {
    try {
      await connectDB();
      const { action, user } = await seedAdminUser();
      console.log(`Admin account ${action}: ${user.email} (role=${user.role})`);
      await mongoose.disconnect();
      process.exit(0);
    } catch (error) {
      console.error("Failed to seed admin account:", error.message);
      await mongoose.disconnect().catch(() => {});
      process.exit(1);
    }
  })();
}

module.exports = { seedAdminUser };
