import mongoose from 'mongoose';

const dispatchAssignmentSchema = new mongoose.Schema(
  {
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
    riderId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    offerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Offer', default: null },
    status: { type: String, enum: ['ACTIVE', 'RELEASED'], default: 'ACTIVE', index: true },
    assignedAt: { type: Date, default: Date.now },
    releasedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false }
);

// DB-level invariant: at most one ACTIVE assignment per order.
dispatchAssignmentSchema.index(
  { orderId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'ACTIVE' },
    name: 'uniq_active_assignment_per_order',
  }
);

export const DispatchAssignment =
  mongoose.models.DispatchAssignment ||
  mongoose.model('DispatchAssignment', dispatchAssignmentSchema);
export default DispatchAssignment;
