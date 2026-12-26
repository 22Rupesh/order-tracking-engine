import mongoose from 'mongoose';

const orderEventSchema = new mongoose.Schema(
  {
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
    type: { type: String, required: true },
    from: { type: String, default: null },
    to: { type: String, default: null },
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    actorRole: { type: String, default: null },
    reason: { type: String, default: null },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

orderEventSchema.index({ orderId: 1, createdAt: 1 });

export const OrderEvent =
  mongoose.models.OrderEvent || mongoose.model('OrderEvent', orderEventSchema);
export default OrderEvent;
