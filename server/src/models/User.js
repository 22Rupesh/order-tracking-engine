import mongoose from 'mongoose';

const lastLocationSchema = new mongoose.Schema(
  {
    lat: { type: Number, default: null },
    lng: { type: Number, default: null },
    heading: { type: Number, default: null },
    speedKmh: { type: Number, default: 0 },
    updatedAt: { type: Date, default: null },
  },
  { _id: false }
);

const userSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    role: {
      type: String,
      enum: ['customer', 'restaurant', 'rider', 'admin'],
      required: true,
      index: true,
    },
    name: { type: String, required: true, trim: true },
    // Rider fields
    capacity: { type: Number, default: 2, min: 0, max: 50 },
    isOnline: { type: Boolean, default: false, index: true },
    activeOrderCount: { type: Number, default: 0, min: 0 },
    activeOrderIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Order' }],
    lastLocation: { type: lastLocationSchema, default: () => ({}) },
    // Restaurant-role users are linked to their Restaurant document.
    restaurantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', default: null },
  },
  { timestamps: true, versionKey: false }
);

export const User = mongoose.models.User || mongoose.model('User', userSchema);
export default User;
