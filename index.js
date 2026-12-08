// server/index.js
const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const connectDB = require("./config/db");
const http = require("http");
const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");
const RideSession = require("./models/RideSession");
const ChatMessage = require("./models/ChatMessage");
const User = require("./models/User");

// ================= ENV + DB =================
dotenv.config();

// ================= EXPRESS APP =================
const app = express();
const server = http.createServer(app);

// ================= MIDDLEWARE =================
const allowedOrigins = (process.env.CLIENT_URL || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const isOriginAllowed = (origin) => {
  if (!origin) return true;
  if (allowedOrigins.includes(origin)) return true;
  try {
    const url = new URL(origin);
    const hostname = url.hostname;
    if (
      allowedOrigins.some(
        (allowed) =>
          allowed === "https://*.vercel.app" &&
          url.protocol === "https:" &&
          hostname.endsWith(".vercel.app")
      )
    ) {
      return true;
    }
    if (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname.startsWith("192.168.") ||
      hostname.startsWith("10.") ||
      hostname.startsWith("172.")
    ) {
      return true;
    }
  } catch {
    // Invalid Origin URL
  }
  return false;
};

app.use((req, res, next) => {
  if (req.headers["access-control-request-private-network"] === "true") {
    res.setHeader("Access-Control-Allow-Private-Network", "true");
  }
  next();
});

app.use(
  cors({
    origin: (origin, cb) => {
      if (isOriginAllowed(origin)) return cb(null, true);
      return cb(null, false);
    },
    credentials: true,
  })
);
app.use(express.json());

// ================= ROUTES =================
app.use("/api/weather", require("./routes/weatherRoutes"));
app.use("/api/routes", require("./routes/routes"));
app.use("/api/routes", require("./routes/routesApi"));
app.use("/api/shared-ride", require("./routes/sharedRide.routes"));
app.use("/api/auth", require("./routes/authRoutes"));
app.use("/api/donations", require("./routes/donationRoutes"));
app.use("/api/personal-ride", require("./routes/personalRide.routes"));
app.use("/api/maps", require("./routes/maps.routes"));
app.use("/api/ai", require("./routes/ai.routes"));

app.get("/", (req, res) => {
  res.send("MetroSetu Backend Running 🚀");
});

// ================= SOCKET.IO =================
const io = new Server(server, {
  cors: {
    origin: (origin, callback) => {
      callback(null, isOriginAllowed(origin));
    },
    methods: ["GET", "POST"],
    credentials: true,
  },
});

// Track real online users: Map<userId, Set<socketId>>
const onlineUsers = new Map();
app.set("io", io);
app.set("onlineUsers", onlineUsers);

function getSessionParticipantIds(session) {
  const ids = new Set((session.participants || []).map((p) => String(p._id || p)));
  if (session.requesterUserId) ids.add(String(session.requesterUserId._id || session.requesterUserId));
  if (session.accepterUserId) ids.add(String(session.accepterUserId._id || session.accepterUserId));
  return [...ids];
}

function getOnlineUserIdsForSession(session) {
  return getSessionParticipantIds(session).filter((uid) => {
    const sockets = onlineUsers.get(uid);
    return sockets && sockets.size > 0;
  });
}

async function emitPresenceForRide(sessionId, sessionDoc = null) {
  try {
    const session =
      sessionDoc ||
      (await RideSession.findById(sessionId).select("requesterUserId accepterUserId participants"));
    if (!session) return;
    const onlineUserIds = getOnlineUserIdsForSession(session);
    io.to(`ride:${sessionId}`).emit("ride:presence", {
      sessionId: String(sessionId),
      onlineUserIds,
    });
  } catch (err) {
    console.warn("emitPresenceForRide:", err.message);
  }
}

// Socket Authentication Middleware (verifies JWT + authoritative role from DB)
io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error("No token provided"));

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (!decoded?.id) return next(new Error("Invalid token"));

    const dbUser = await User.findById(decoded.id).select("role isDriver name").lean();
    if (!dbUser) return next(new Error("User not found"));

    socket.userId = String(dbUser._id);
    socket.role = dbUser.role === "admin" ? "admin" : "user";
    socket.isAdmin = socket.role === "admin";
    next();
  } catch {
    next(new Error("Invalid token"));
  }
});

// Socket Connection (register listeners synchronously before async presence/profile lookup)
io.on("connection", (socket) => {
  console.log(`🔌 Socket connected: ${socket.id} | User: ${socket.userId}`);
  socket.joinedRideIds = new Set();
  socket.userName = "Rider";

  if (socket.userId) {
    socket.join(`user:${socket.userId}`);
    if (!onlineUsers.has(socket.userId)) {
      onlineUsers.set(socket.userId, new Set());
    }
    onlineUsers.get(socket.userId).add(socket.id);
  }

  if (socket.isAdmin) {
    socket.join("admin");
  }

  socket.on("join:group", ({ groupId }) => {
    if (groupId) socket.join(`group:${groupId}`);
  });

  socket.on("join:ride", async (payload = {}) => {
    const sessionId = payload.rideId || payload.sessionId;
    if (!sessionId) return;
    try {
      const session = await RideSession.findById(sessionId).select(
        "requesterUserId accepterUserId participants status"
      );
      if (!session) return;
      const allowed = getSessionParticipantIds(session).includes(String(socket.userId));
      if (!allowed && !socket.isAdmin) {
        socket.emit("error", { message: "Unauthorized ride room access" });
        return;
      }

      socket.join(`ride:${sessionId}`);
      socket.joinedRideIds.add(String(sessionId));

      // Mark existing messages from others as delivered to this user
      if (!socket.isAdmin && socket.userId) {
        const deliveryRes = await ChatMessage.updateMany(
          {
            rideSession: sessionId,
            sender: { $ne: socket.userId },
            deliveredTo: { $ne: socket.userId },
          },
          { $addToSet: { deliveredTo: socket.userId } }
        );
        if (deliveryRes.modifiedCount > 0) {
          io.to(`ride:${sessionId}`).emit("ride:messages_delivered", {
            sessionId: String(sessionId),
            userId: String(socket.userId),
          });
        }
      }

      await emitPresenceForRide(sessionId, session);
    } catch {
      socket.emit("error", { message: "Unable to join ride room" });
    }
  });

  socket.on("leave:ride", async (payload = {}) => {
    const sessionId = payload.rideId || payload.sessionId;
    if (!sessionId) return;
    socket.leave(`ride:${sessionId}`);
    socket.joinedRideIds.delete(String(sessionId));
    await emitPresenceForRide(sessionId);
  });

  socket.on("ride:typing", async (payload = {}) => {
    const sessionId = payload.sessionId || payload.rideId;
    if (!sessionId) return;
    try {
      const inRoom = socket.joinedRideIds.has(String(sessionId));
      if (!inRoom) {
        const session = await RideSession.findById(sessionId).select(
          "requesterUserId accepterUserId participants status"
        );
        if (!session || !getSessionParticipantIds(session).includes(String(socket.userId))) {
          return;
        }
      }
      socket.to(`ride:${sessionId}`).emit("ride:typing", {
        sessionId: String(sessionId),
        userId: String(socket.userId),
        userName: socket.userName || "Rider",
        isTyping: Boolean(payload.isTyping),
      });
    } catch (err) {
      console.warn("ride:typing:", err.message);
    }
  });

  socket.on("disconnect", async () => {
    console.log(`❌ Socket disconnected: ${socket.id}`);
    if (socket.userId && onlineUsers.has(socket.userId)) {
      const set = onlineUsers.get(socket.userId);
      set.delete(socket.id);
      if (set.size === 0) onlineUsers.delete(socket.userId);
    }
    for (const sid of socket.joinedRideIds || []) {
      await emitPresenceForRide(sid);
    }
  });

  // Hydrate userName & broadcast online presence asynchronously after handlers are bound
  (async () => {
    try {
      if (socket.userId && socket.userId !== "admin") {
        const u = await User.findById(socket.userId).select("name").lean();
        socket.userName = u?.name || "Rider";

        const userSessions = await RideSession.find({
          $or: [
            { requesterUserId: socket.userId },
            { accepterUserId: socket.userId },
            { participants: socket.userId },
          ],
          status: { $nin: ["cancelled", "completed", "expired", "rejected"] },
        }).select("_id requesterUserId accepterUserId participants");
        for (const sess of userSessions) {
          await emitPresenceForRide(sess._id, sess);
        }
      }
    } catch (err) {
      console.warn("presence init:", err.message);
    }
  })();
});

// Background maintenance: idle chat expiry, request expiry, and driver offer timeouts (every 60s)
const { expireIdleSessions } = require("./controllers/rideSession.controller");
const { expireSharedRideRequests } = require("./controllers/sharedRide.controller");
const { processDriverOfferTimeouts } = require("./services/driverMatchingService");

setInterval(async () => {
  try {
    await expireIdleSessions(io);
  } catch (e) {
    console.warn("expireIdleSessions:", e.message);
  }
  try {
    await expireSharedRideRequests(io);
  } catch (e) {
    console.warn("expireSharedRideRequests:", e.message);
  }
  try {
    await processDriverOfferTimeouts(io);
  } catch (e) {
    console.warn("processDriverOfferTimeouts:", e.message);
  }
}, 60 * 1000);

// ================= START SERVER =================
const PORT = process.env.PORT || 5000;

async function startServer() {
  try {
    await connectDB();
    server.listen(PORT, "0.0.0.0", () => {
      console.log(`🚀 Server running on port ${PORT}`);
    });
  } catch (error) {
    console.error("❌ Database startup failed:", error.message);
    process.exit(1);
  }
}

startServer();
