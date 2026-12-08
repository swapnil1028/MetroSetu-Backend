const mongoose = require("mongoose");

const connectDB = async () => {
  if (process.env.USE_IN_MEMORY_DB === "true") {
    const { MongoMemoryServer } = require("mongodb-memory-server");
    const mongoServer = await MongoMemoryServer.create();
    const mongoUri = mongoServer.getUri();
    await mongoose.connect(mongoUri);
    console.log("✅ Connected to In-Memory MongoDB Server (USE_IN_MEMORY_DB=true)");
    return;
  }

  // An explicit database URI must never silently switch data stores.
  if (process.env.MONGO_URI) {
    try {
      await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
      console.log("✅ Connected to configured MongoDB database");
      return;
    } catch (error) {
      throw new Error(
        `Configured MONGO_URI connection failed; refusing to use another database: ${error.message}\n` +
          `Hint: Update MONGO_URI in server/.env with a reachable MongoDB URI, or run "npm run dev:memory" for local in-memory MongoDB.`
      );
    }
  }

  // Try local MongoDB fallback
  try {
    const localUri = "mongodb://127.0.0.1:27017/metrosetu";
    await mongoose.connect(localUri, { serverSelectionTimeoutMS: 3000 });
    console.log("✅ Connected to Local MongoDB (127.0.0.1:27017)");
    return;
  } catch (error) {
    console.warn("⚠️ Local MongoDB connection failed:", error.message);
  }

  // Fallback to In-Memory Mongo Database if mongodb-memory-server is installed
  try {
    const { MongoMemoryServer } = require("mongodb-memory-server");
    const mongoServer = await MongoMemoryServer.create();
    const mongoUri = mongoServer.getUri();
    await mongoose.connect(mongoUri);
    console.log("✅ Connected to In-Memory MongoDB Server (Fallback Mode)");
  } catch (memError) {
    throw new Error(`All MongoDB connection methods failed: ${memError.message}`);
  }
};

module.exports = connectDB;


