import mongoose from 'mongoose';
import { getMongoUri } from './env.js';

// Values sent as objects (e.g. { "$gt": "" }) are wrapped in $eq instead of being
// treated as query operators — a second line of defence against NoSQL injection.
mongoose.set('sanitizeFilter', true);
mongoose.set('strictQuery', true);

// One shared connection promise: concurrent requests on a cold serverless start
// all wait for the same connect() instead of seeing a half-open connection.
let connecting = null;

export const connectDB = async () => {
  if (mongoose.connection.readyState === 1) return mongoose.connection;
  if (!connecting) {
    connecting = mongoose
      .connect(getMongoUri(), { serverSelectionTimeoutMS: 8000, maxPoolSize: 10 })
      .then((conn) => {
        if (process.env.NODE_ENV !== 'test') {
          console.log(`[MongoDB] connected: ${conn.connection.host}/${conn.connection.name}`);
        }
        return conn.connection;
      })
      .catch((error) => {
        connecting = null; // allow the next request to retry
        console.error(`[MongoDB] connection error: ${error.message}`);
        throw error;
      });
  }
  return connecting;
};

export const dbState = () =>
  ['disconnected', 'connected', 'connecting', 'disconnecting'][mongoose.connection.readyState] || 'unknown';
