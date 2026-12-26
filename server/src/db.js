import mongoose from 'mongoose';
import { ALL_MODELS } from './models/index.js';

/**
 * Connects Mongoose and waits for all model indexes (unique / partial / TTL)
 * to be built. Index creation matters for the idempotency and no-double-offer
 * invariants, so callers must await this before serving requests.
 * @param {string} uri
 */
export async function connectDb(uri) {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(uri, {
      serverSelectionTimeoutMS: 15000,
      autoIndex: true,
    });
  }
  await Promise.all(ALL_MODELS.map((model) => model.init()));
  return mongoose.connection;
}

export async function disconnectDb() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}

export function isDbConnected() {
  return mongoose.connection.readyState === 1;
}

/**
 * Ensures the connected deployment supports multi-document transactions.
 * Throws a clear diagnostic when connected to a standalone mongod.
 */
export async function assertReplicaSet() {
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!hello.setName) {
    throw new Error(
      'MongoDB is not running as a replica set. Transactions require a replica set ' +
        '(use docker-compose mongo:8.0 with --replSet rs0, or MongoDB Atlas).'
    );
  }
  return hello.setName;
}
