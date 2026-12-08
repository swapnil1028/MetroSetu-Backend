const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { MongoMemoryServer } = require("mongodb-memory-server");

const User = require("../models/User");
const { seedAdminUser } = require("../scripts/seedAdmin");

test("Role-Based Authentication (RBAC) enforcement across auth, admin routes, and live role updates", async (t) => {
  let mongod;
  let server;

  t.after(async () => {
    try { server?.closeAllConnections?.(); } catch { /* noop */ }
    if (server?.listening) {
      await new Promise((r) => server.close(() => r()));
    }
    try { await mongoose.disconnect(); } catch { /* noop */ }
    try { await mongod?.stop(); } catch { /* noop */ }
  });

  process.env.JWT_SECRET = "rbac_test_secret_key";
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await User.init();

  const app = express();
  app.use(express.json());
  app.use("/api/auth", require("../routes/authRoutes"));
  app.use("/api/donations", require("../routes/donationRoutes"));

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const api = async (path, { method = "GET", token = null, body = null } = {}) => {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: res.status, data };
  };

  // 1. Signup blocks admin self-assignment and defaults role to "user"
  const maliciousSignup = await api("/api/auth/signup", {
    method: "POST",
    body: {
      name: "Mallory",
      email: "mallory@test.com",
      phone: "9000000001",
      password: "Password123!",
      gender: "Female",
      role: "admin",
    },
  });
  assert.equal(maliciousSignup.status, 403);

  const normalSignup = await api("/api/auth/signup", {
    method: "POST",
    body: {
      name: "Alice Commuter",
      email: "alice@test.com",
      phone: "9000000002",
      password: "Password123!",
      gender: "Female",
    },
  });
  assert.equal(normalSignup.status, 201);
  assert.equal(normalSignup.data.user.role, "user");

  // 2. Normal user login & /api/auth/me hydration
  const userLogin = await api("/api/auth/login", {
    method: "POST",
    body: { email: "alice@test.com", password: "Password123!" },
  });
  assert.equal(userLogin.status, 200);
  assert.equal(userLogin.data.user.role, "user");
  const userToken = userLogin.data.token;
  const userDecoded = jwt.verify(userToken, process.env.JWT_SECRET);
  assert.equal(userDecoded.role, "user");

  const userMe = await api("/api/auth/me", { token: userToken });
  assert.equal(userMe.status, 200);
  assert.equal(userMe.data.user.role, "user");
  assert.equal(userMe.data.user.isAdmin, false);

  // 3. Seed admin account & verify password hashed + unified login + /api/auth/me
  const { user: seededAdmin } = await seedAdminUser({
    name: "Seeded Admin",
    email: "admin@metrosetu.in",
    phone: "9999999999",
    password: "StrongAdminPassword123!",
  });
  assert.equal(seededAdmin.role, "admin");
  assert.notEqual(seededAdmin.password, "StrongAdminPassword123!");
  assert.equal(await bcrypt.compare("StrongAdminPassword123!", seededAdmin.password), true);

  const adminLogin = await api("/api/auth/login", {
    method: "POST",
    body: { email: "admin@metrosetu.in", password: "StrongAdminPassword123!" },
  });
  assert.equal(adminLogin.status, 200);
  assert.equal(adminLogin.data.user.role, "admin");
  const adminToken = adminLogin.data.token;

  const adminMe = await api("/api/auth/me", { token: adminToken });
  assert.equal(adminMe.status, 200);
  assert.equal(adminMe.data.user.role, "admin");
  assert.equal(adminMe.data.user.isAdmin, true);

  // 4. Unauthenticated user receives 401 on protected & admin endpoints
  assert.equal((await api("/api/auth/me")).status, 401);
  assert.equal((await api("/api/auth/admin/users")).status, 401);
  assert.equal((await api("/api/donations")).status, 401);

  // 5. Normal user receives 403 on all admin-only endpoints (even with forged JWT role claim)
  const adminOnlyPaths = [
    "/api/auth/admin/users",
    "/api/auth/admin/history",
    "/api/auth/admin/sos-alerts",
    "/api/auth/concession/applicants",
    "/api/auth/driver/applicants",
    "/api/donations",
  ];
  for (const path of adminOnlyPaths) {
    const res = await api(path, { token: userToken });
    assert.equal(res.status, 403, `Expected 403 for normal user on ${path}, got ${res.status}`);
  }

  // Document endpoints verify DB role, not JWT claims
  const forgedToken = jwt.sign(
    { id: userLogin.data.user.id, role: "admin", isAdmin: true },
    process.env.JWT_SECRET
  );
  assert.equal((await api("/api/auth/admin/users", { token: forgedToken })).status, 403);
  assert.equal(
    (await api(`/api/auth/concession/document/${userLogin.data.user.id}/studentId`, { token: forgedToken })).status,
    403
  );

  // Normal user cannot change any role (including their own)
  const selfPromote = await api(`/api/auth/admin/users/${userLogin.data.user.id}/role`, {
    method: "PATCH",
    token: userToken,
    body: { role: "admin" },
  });
  assert.equal(selfPromote.status, 403);

  // 6. Admin accesses all admin-only endpoints successfully
  for (const path of adminOnlyPaths) {
    const res = await api(path, { token: adminToken });
    assert.equal(res.status, 200, `Expected 200 for admin on ${path}, got ${res.status}`);
  }

  // Admin cannot demote themselves
  const adminSelfDemote = await api(`/api/auth/admin/users/${seededAdmin._id}/role`, {
    method: "PATCH",
    token: adminToken,
    body: { role: "user" },
  });
  assert.equal(adminSelfDemote.status, 400);

  // 7. Changing a user's role takes effect immediately for existing JWTs
  const promoteRes = await api(`/api/auth/admin/users/${userLogin.data.user.id}/role`, {
    method: "PATCH",
    token: adminToken,
    body: { role: "admin" },
  });
  assert.equal(promoteRes.status, 200);
  assert.equal(promoteRes.data.user.role, "admin");

  // Existing userToken (which carried role: "user" in JWT payload!) now has DB role "admin"
  const promotedAccess = await api("/api/auth/admin/users", { token: userToken });
  assert.equal(promotedAccess.status, 200);
  const promotedMe = await api("/api/auth/me", { token: userToken });
  assert.equal(promotedMe.data.user.role, "admin");

  // Demote back to "user" -> existing token immediately loses admin access (403)
  const demoteRes = await api(`/api/auth/admin/users/${userLogin.data.user.id}/role`, {
    method: "PATCH",
    token: adminToken,
    body: { role: "user" },
  });
  assert.equal(demoteRes.status, 200);
  assert.equal(demoteRes.data.user.role, "user");

  const demotedAccess = await api("/api/auth/admin/users", { token: userToken });
  assert.equal(demotedAccess.status, 403);
});
