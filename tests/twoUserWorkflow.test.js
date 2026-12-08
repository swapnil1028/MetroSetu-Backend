// server/tests/twoUserWorkflow.test.js
// End-to-end two-user integration test (Passenger A + Passenger B + Driver)
// using mongodb-memory-server, Express HTTP APIs, and Socket.IO clients.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");
const { io: Client } = require("socket.io-client");
const { MongoMemoryServer } = require("mongodb-memory-server");

const User = require("../models/User");
const ChatMessage = require("../models/ChatMessage");
const RideSession = require("../models/RideSession");

test("Two-user shared ride + chat + pickup/time negotiation + driver dispatch workflow", async (t) => {
  let mongod;
  let server;
  let io;
  let sockA;
  let sockB;

  t.after(async () => {
    try { sockA?.disconnect(); } catch { /* noop */ }
    try { sockB?.disconnect(); } catch { /* noop */ }
    try { io?.close(); } catch { /* noop */ }
    try { server?.closeAllConnections?.(); } catch { /* noop */ }
    if (server?.listening) {
      await new Promise((r) => server.close(() => r()));
    }
    try { await mongoose.disconnect(); } catch { /* noop */ }
    try { await mongod?.stop(); } catch { /* noop */ }
  });

  process.env.JWT_SECRET = "test_secret_metrosetu";
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  const RideRequest = require("../models/RideRequest");
  await Promise.all([
    User.init(),
    RideRequest.init(),
    RideSession.init(),
    ChatMessage.init(),
  ]);

  const app = express();
  app.use(express.json());
  server = http.createServer(app);
  io = new Server(server);
  const onlineUsers = new Map();
  app.set("io", io);
  app.set("onlineUsers", onlineUsers);

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    socket.userId = String(decoded.id);
    next();
  });

  io.on("connection", (socket) => {
    socket.join(`user:${socket.userId}`);
    if (!onlineUsers.has(socket.userId)) onlineUsers.set(socket.userId, new Set());
    onlineUsers.get(socket.userId).add(socket.id);
    socket.on("join:ride", ({ rideId }) => {
      socket.join(`ride:${rideId}`);
      socket.emit("joined:ride", { rideId });
    });
    socket.on("ride:typing", ({ sessionId, isTyping }) => {
      socket.to(`ride:${sessionId}`).emit("ride:typing", { sessionId, userId: socket.userId, isTyping });
    });
  });

  app.use("/api/shared-ride", require("../routes/sharedRide.routes"));
  app.use("/api/ai", require("../routes/ai.routes"));

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const userA = await User.create({
    name: "Passenger A",
    email: "a@test.com",
    phone: "9999999991",
    password: "hash",
    gender: "Female",
    lastLocation: { type: "Point", coordinates: [73.8585, 18.5018] },
    lastLocationUpdatedAt: new Date(),
  });
  const userB = await User.create({
    name: "Passenger B",
    email: "b@test.com",
    phone: "9999999992",
    password: "hash",
    gender: "Female",
    lastLocation: { type: "Point", coordinates: [73.8592, 18.5025] },
    lastLocationUpdatedAt: new Date(),
  });
  const driver = await User.create({
    name: "Driver Raj",
    email: "d@test.com",
    phone: "9999999993",
    password: "hash",
    gender: "Male",
    isDriver: true,
    driverApproved: true,
    driverAvailability: "available",
    vehicleType: "Auto",
    vehicleCapacity: 3,
    vehicleNumber: "MH12AB1234",
    lastLocation: { type: "Point", coordinates: [73.8588, 18.5021] },
    lastLocationUpdatedAt: new Date(),
  });

  const tokA = jwt.sign({ id: userA._id }, process.env.JWT_SECRET);
  const tokB = jwt.sign({ id: userB._id }, process.env.JWT_SECRET);
  const tokD = jwt.sign({ id: driver._id }, process.env.JWT_SECRET);

  const api = async (path, tok, method = "GET", body = null) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tok}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  // 1. Passenger A creates ride request & invites Passenger B
  const reqRes = await api("/api/shared-ride/request", tokA, "POST", {
    sourceLat: 18.5018,
    sourceLng: 73.8585,
    destinationName: "Kondhwa",
    destinationLat: 18.469,
    destinationLng: 73.890,
    departureTime: new Date(Date.now() + 20 * 60000).toISOString(),
    womenOnly: true,
  });
  assert.equal(reqRes.status, 201);
  assert.equal(reqRes.data.invitedCount, 1);

  // 2. Passenger B checks pending invitations and accepts
  const invRes = await api("/api/shared-ride/invitations", tokB);
  assert.equal(invRes.data.count, 1);
  const acceptRes = await api(`/api/shared-ride/invitation/${invRes.data.invitations[0].invitationId}/accept`, tokB, "POST");
  assert.equal(acceptRes.status, 201);
  const sessionId = acceptRes.data.session._id;

  // 3. Connect sockets for typing & messaging verification
  sockA = Client(baseUrl, { auth: { token: tokA }, transports: ["websocket"] });
  sockB = Client(baseUrl, { auth: { token: tokB }, transports: ["websocket"] });
  await Promise.all([
    new Promise((r) => sockA.on("connect", r)),
    new Promise((r) => sockB.on("connect", r)),
  ]);
  const joinedA = new Promise((r) => sockA.once("joined:ride", r));
  const joinedB = new Promise((r) => sockB.once("joined:ride", r));
  sockA.emit("join:ride", { rideId: sessionId });
  sockB.emit("join:ride", { rideId: sessionId });
  await Promise.all([joinedA, joinedB]);

  const typingSeen = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for ride:typing")), 5000);
    sockB.on("ride:typing", (p) => {
      if (p.isTyping && String(p.userId) === String(userA._id)) {
        clearTimeout(timer);
        resolve(p);
      }
    });
  });
  sockA.emit("ride:typing", { sessionId, isTyping: true });
  await typingSeen;

  // 4. Exchange message + mark read receipt in MongoDB
  const msgRes = await api(`/api/shared-ride/session/${sessionId}/message`, tokA, "POST", {
    text: "Meet at Swargate Gate?",
  });
  assert.equal(msgRes.status, 201);

  const readRes = await api(`/api/shared-ride/session/${sessionId}/read`, tokB, "POST", {
    messageIds: [msgRes.data.message._id],
  });
  assert.equal(readRes.status, 200);
  assert.equal(readRes.data.updatedCount, 1);
  const persistedMsg = await ChatMessage.findById(msgRes.data.message._id).lean();
  assert.equal(persistedMsg.readBy.some((r) => String(r.user) === String(userB._id)), true);

  // 5. Pickup proposal & mutual acceptance
  const propPickup = await api(`/api/shared-ride/session/${sessionId}/propose-pickup`, tokA, "POST", {
    lat: 18.5021,
    lng: 73.8589,
    name: "Swargate Auto Bay",
    address: "Swargate, Pune",
  });
  assert.equal(propPickup.status, 200);
  const accPickup = await api(`/api/shared-ride/session/${sessionId}/accept-pickup`, tokB, "POST");
  assert.equal(accPickup.data.finalized, true);

  // 6. Both confirm ride -> find driver -> driver accepts atomically
  await api(`/api/shared-ride/session/${sessionId}/confirm`, tokA, "POST");
  const confB = await api(`/api/shared-ride/session/${sessionId}/confirm`, tokB, "POST");
  assert.ok(confB.data.booking);

  const findDrv = await api(`/api/shared-ride/session/${sessionId}/find-driver`, tokA, "POST");
  assert.equal(findDrv.data.status, "offer_sent");

  const drvAcc = await api(`/api/shared-ride/session/${sessionId}/driver/accept`, tokD, "POST");
  assert.equal(drvAcc.status, 200);
  const finalSession = await RideSession.findById(sessionId).lean();
  assert.equal(finalSession.status, "driver_assigned");
  assert.equal(String(finalSession.driverAssignment.driverId), String(driver._id));

  // 7. MetroSathi AI grounded query
  const aiRes = await api("/api/ai/chat", tokA, "POST", {
    message: "What is my active ride and driver status?",
  });
  assert.equal(aiRes.status, 200);
  assert.ok(aiRes.data.reply.includes("Driver Raj"));

  sockA.disconnect();
  sockB.disconnect();
});
