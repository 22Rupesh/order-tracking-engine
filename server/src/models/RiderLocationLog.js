import mongoose from 'mongoose';
import { pointSchema } from './Restaurant.js';

const riderLocationLogSchema = new mongoose.Schema(
  {
    riderId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    location: { type: pointSchema, required: true },
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    heading: { type: Number, default: null },
    speedKmh: { type: Number, default: 0 },
    recordedAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

riderLocationLogSchema.index({ location: '2dsphere' });
// Sampled route history is kept for 7 days.
riderLocationLogSchema.index(
  { recordedAt: 1 },
  { expireAfterSeconds: 7 * 24 * 60 * 60, name: 'ttl_location_logs_7d' }
);

export const RiderLocationLog =
  mongoose.models.RiderLocationLog || mongoose.model('RiderLocationLog', riderLocationLogSchema);
export default RiderLocationLog;
