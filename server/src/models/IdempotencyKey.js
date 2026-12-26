import mongoose from 'mongoose';

const idempotencyKeySchema = new mongoose.Schema(
  {
    key: { type: String, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    requestHash: { type: String, required: true },
    status: { type: String, enum: ['IN_PROGRESS', 'COMPLETED'], default: 'IN_PROGRESS' },
    statusCode: { type: Number, default: null },
    responseBody: { type: mongoose.Schema.Types.Mixed, default: null },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { timestamps: true, versionKey: false }
);

// One idempotency record per (key, user).
idempotencyKeySchema.index({ key: 1, userId: 1 }, { unique: true, name: 'uniq_idem_key_user' });
// Records expire after 24h.
idempotencyKeySchema.index({ createdAt: 1 }, { expireAfterSeconds: 86400, name: 'ttl_idem_24h' });

export const IdempotencyKey =
  mongoose.models.IdempotencyKey || mongoose.model('IdempotencyKey', idempotencyKeySchema);
export default IdempotencyKey;
