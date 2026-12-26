import mongoose from 'mongoose';

const offerSchema = new mongoose.Schema(
  {
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
    riderId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    restaurantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', default: null },
    status: {
      type: String,
      enum: ['PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED'],
      default: 'PENDING',
      index: true,
    },
    expiresAt: { type: Date, required: true },
    respondedAt: { type: Date, default: null },
    batched: { type: Boolean, default: false },
    distanceKm: { type: Number, default: null },
    attempt: { type: Number, default: 0 },
  },
  { timestamps: true, versionKey: false }
);

// DB-level invariant: an order can never have more than ONE PENDING offer,
// even if two dispatch workers run concurrently with split brain.
offerSchema.index(
  { orderId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'PENDING' },
    name: 'uniq_pending_offer_per_order',
  }
);
offerSchema.index({ riderId: 1, status: 1, expiresAt: 1 });
offerSchema.index({ status: 1, expiresAt: 1 });

export const Offer = mongoose.models.Offer || mongoose.model('Offer', offerSchema);
export default Offer;
