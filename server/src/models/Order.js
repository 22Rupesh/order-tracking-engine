import mongoose from 'mongoose';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
];

export const TERMINAL_STATUSES = ['DELIVERED', 'CANCELLED'];

const orderItemSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    price: { type: Number, required: true, min: 0 },
    qty: { type: Number, required: true, min: 1 },
  },
  { _id: false }
);

const dropoffSchema = new mongoose.Schema(
  {
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    text: { type: String, default: '' },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    restaurantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Restaurant',
      required: true,
      index: true,
    },
    items: { type: [orderItemSchema], required: true, validate: (v) => v.length > 0 },
    subtotal: { type: Number, required: true, min: 0 },
    deliveryFee: { type: Number, required: true, min: 0 },
    surgeMultiplier: { type: Number, default: 1, min: 1 },
    total: { type: Number, required: true, min: 0 },
    status: { type: String, enum: ORDER_STATUSES, default: 'PLACED', index: true },
    paymentStatus: { type: String, enum: ['PENDING', 'PAID'], default: 'PENDING', index: true },
    assignedRiderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    assignedAt: { type: Date, default: null },
    batchGroupId: { type: String, default: null, index: true },
    dropoff: { type: dropoffSchema, required: true },
    // Riders whose offers expired or who went offline for this order.
    excludedRiderIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    excludedZones: { type: [String], default: [] },
    dispatchAttempt: { type: Number, default: 0 },
    acceptedAt: { type: Date, default: null },
    readyAt: { type: Date, default: null },
    pickedUpAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    paidAt: { type: Date, default: null },
    cancelReason: { type: String, default: null },
  },
  { timestamps: true, versionKey: false }
);

orderSchema.index({ status: 1, assignedRiderId: 1 });
orderSchema.index({ restaurantId: 1, createdAt: -1 });

export const Order = mongoose.models.Order || mongoose.model('Order', orderSchema);
export default Order;
