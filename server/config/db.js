const mongoose = require('mongoose');

let isConnected = false;
let connectPromise = null;

mongoose.connection.on('connected', () => {
  isConnected = true;
});

mongoose.connection.on('disconnected', () => {
  isConnected = false;
});

/**
 * Connect to MongoDB Atlas using MONGODB_URI.
 * Gracefully deduplicates concurrent cold-start connection attempts on Passenger.
 */
async function connectDB() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.warn('[DB] MONGODB_URI not set. Running in localStorage-only mode.');
    return false;
  }

  if (mongoose.connection.readyState === 1) {
    isConnected = true;
    return true;
  }

  if (connectPromise) {
    return connectPromise;
  }

  connectPromise = mongoose
    .connect(uri, {
      serverSelectionTimeoutMS: 5000,
    })
    .then(() => {
      isConnected = true;
      connectPromise = null;
      console.log('[DB] Connected to MongoDB Atlas');
      return true;
    })
    .catch((err) => {
      isConnected = false;
      connectPromise = null;
      console.error('[DB] MongoDB connection error:', err.message);
      return false;
    });

  return connectPromise;
}

/**
 * Await any in-flight cold-start MongoDB connection (or reconnect if dropped)
 * before handling API requests so Passenger cold-starts never falsely report dbConnected: false.
 */
async function ensureDBConnected() {
  if (mongoose.connection.readyState === 1) {
    isConnected = true;
    return true;
  }
  if (!process.env.MONGODB_URI) {
    return false;
  }
  return connectDB();
}

function getDBStatus() {
  return isConnected && mongoose.connection.readyState === 1;
}

module.exports = { connectDB, ensureDBConnected, getDBStatus };
