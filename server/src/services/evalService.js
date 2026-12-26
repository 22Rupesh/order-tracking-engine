import { randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { User, Restaurant } from '../models/index.js';
import { signToken } from '../middleware/auth.js';
import { offsetLatLng } from '../utils/geo.js';
import { REDIS_KEYS } from './locationService.js';

export const DEFAULT_MENU = [
  { name: 'Margherita Pizza', price: 299 },
  { name: 'Garlic Bread', price: 149 },
  { name: 'Tomato Pasta', price: 249 },
  { name: 'Coke', price: 60 },
];

export const DEFAULT_NEAR = { lat: 12.9716, lng: 77.5946 };

function jitterAround(near) {
  // 50m - 400m jitter so actors are near but not on top of each other.
  const km = (50 + Math.random() * 350) / 1000;
  return offsetLatLng(near.lat, near.lng, km);
}

/**
 * Seeds riders, restaurants and customers for automated evaluation (eval hook).
 * Riders are online in MongoDB AND hot-indexed in Redis GEO/heartbeat so
 * dispatch can find them immediately.
 */
export async function seedEvalActors(ctx, input) {
  const near = input.near ?? DEFAULT_NEAR;
  const nRiders = input.riders ?? 1;
  const nRestaurants = input.restaurants ?? 1;
  const nCustomers = input.customers ?? 1;
  const riderCapacity = input.rider_capacity ?? ctx.config.defaultRiderCapacity;
  const batchTag = randomUUID().slice(0, 12);
  // One bcrypt hash reused for synthetic actors keeps seeding fast.
  const passwordHash = await bcrypt.hash(`eval-${randomBytes(8).toString('hex')}`, 10);
  const nowMs = Date.now();

  const riderUsers = [];
  const riderOut = [];
  for (let i = 0; i < nRiders; i += 1) {
    const id = new mongoose.Types.ObjectId();
    const loc = jitterAround(near);
    const doc = {
      _id: id,
      email: `eval-rider-${batchTag}-${i}-${randomUUID().slice(0, 6)}@tomato.test`,
      passwordHash,
      role: 'rider',
      name: `Eval Rider ${i + 1}`,
      capacity: riderCapacity,
      isOnline: true,
      activeOrderCount: 0,
      activeOrderIds: [],
      lastLocation: {
        lat: loc.lat,
        lng: loc.lng,
        heading: 0,
        speedKmh: 0,
        updatedAt: new Date(nowMs),
      },
    };
    riderUsers.push(doc);
    riderOut.push({ id, token: signToken(doc, ctx.config), capacity: riderCapacity });
  }

  const restaurantOwners = [];
  const restaurantDocs = [];
  for (let i = 0; i < nRestaurants; i += 1) {
    const ownerId = new mongoose.Types.ObjectId();
    const restaurantId = new mongoose.Types.ObjectId();
    const loc = jitterAround(near);
    restaurantOwners.push({
      _id: ownerId,
      email: `eval-restaurant-${batchTag}-${i}-${randomUUID().slice(0, 6)}@tomato.test`,
      passwordHash,
      role: 'restaurant',
      name: `Eval Restaurant Owner ${i + 1}`,
      restaurantId,
      capacity: 0,
    });
    restaurantDocs.push({
      _id: restaurantId,
      name: `Eval Restaurant ${i + 1}`,
      ownerId,
      location: { type: 'Point', coordinates: [loc.lng, loc.lat] },
      address: `Eval Street ${i + 1}`,
      menu: DEFAULT_MENU,
    });
  }

  const customers = [];
  for (let i = 0; i < nCustomers; i += 1) {
    const id = new mongoose.Types.ObjectId();
    const doc = {
      _id: id,
      email: `eval-customer-${batchTag}-${i}-${randomUUID().slice(0, 6)}@tomato.test`,
      passwordHash,
      role: 'customer',
      name: `Eval Customer ${i + 1}`,
      capacity: 0,
    };
    customers.push(doc);
  }

  if (riderUsers.length > 0) await User.insertMany(riderUsers, { ordered: true });
  if (restaurantOwners.length > 0) await User.insertMany(restaurantOwners, { ordered: true });
  if (restaurantDocs.length > 0) await Restaurant.insertMany(restaurantDocs, { ordered: true });
  if (customers.length > 0) await User.insertMany(customers, { ordered: true });

  if (riderUsers.length > 0) {
    const pipe = ctx.redis.pipeline();
    for (const rider of riderUsers) {
      const rid = String(rider._id);
      const { lat, lng } = rider.lastLocation;
      pipe.geoadd(REDIS_KEYS.geo, lng, lat, rid);
      pipe.zadd(REDIS_KEYS.lastSeen, nowMs, rid);
      pipe.hset(REDIS_KEYS.riderMeta(rid), {
        lat: String(lat),
        lng: String(lng),
        heading: '0',
        speed: '0',
        updatedAt: String(nowMs),
      });
      pipe.sadd(REDIS_KEYS.online, rid);
      pipe.sadd(REDIS_KEYS.dirty, rid);
    }
    await pipe.exec();
  }

  return {
    riders: riderOut.map((r) => ({ id: String(r.id), token: r.token, capacity: r.capacity })),
    restaurants: restaurantDocs.map((r, i) => ({
      id: String(r._id),
      token: signToken(restaurantOwners[i], ctx.config),
    })),
    customers: customers.map((c) => ({ id: String(c._id), token: signToken(c, ctx.config) })),
  };
}
