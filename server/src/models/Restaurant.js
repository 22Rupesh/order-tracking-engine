import mongoose from 'mongoose';

export const pointSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ['Point'], default: 'Point' },
    coordinates: {
      type: [Number],
      required: true,
      validate: {
        validator: (v) => Array.isArray(v) && v.length === 2 && v.every(Number.isFinite),
        message: 'coordinates must be [lng, lat]',
      },
    },
  },
  { _id: false }
);

const menuItemSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    price: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const restaurantSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    location: { type: pointSchema, required: true },
    address: { type: String, default: '' },
    menu: { type: [menuItemSchema], default: [] },
  },
  { timestamps: true, versionKey: false }
);

restaurantSchema.index({ location: '2dsphere' });

export const Restaurant =
  mongoose.models.Restaurant || mongoose.model('Restaurant', restaurantSchema);
export default Restaurant;
