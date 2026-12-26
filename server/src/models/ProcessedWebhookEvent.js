import mongoose from 'mongoose';

const processedWebhookEventSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true, unique: true },
    type: { type: String, required: true },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
    amount: { type: Number, default: null },
    processedAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

export const ProcessedWebhookEvent =
  mongoose.models.ProcessedWebhookEvent ||
  mongoose.model('ProcessedWebhookEvent', processedWebhookEventSchema);
export default ProcessedWebhookEvent;
