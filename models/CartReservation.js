const mongoose = require('mongoose');

const cartReservationSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true
  },
  sessionId: { type: String, required: true, trim: true, index: true },
  tableNumber: { type: String, trim: true },
  menuItemId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MenuItem',
    required: true,
    index: true
  },
  variantName: { type: String, default: 'Default', trim: true },
  addons: [
    {
      name: { type: String, trim: true },
      price: { type: Number, default: 0 }
    }
  ],
  quantity: { type: Number, required: true, min: 1 },
  expiresAt: {
    type: Date,
    required: true,
    default: () => new Date(Date.now() + 10 * 60 * 1000) // 10-minute default QR cart hold
  }
}, { timestamps: true });

cartReservationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
cartReservationSchema.index({ tenantId: 1, sessionId: 1, menuItemId: 1, variantName: 1 });

module.exports = mongoose.model('CartReservation', cartReservationSchema);
