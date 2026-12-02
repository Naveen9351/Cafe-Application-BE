const mongoose = require('mongoose');

const inventorySchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true
  },
  itemName: { type: String, required: true, trim: true },
  category: {
    type: String,
    enum: ['Dairy', 'Coffee & Beverages', 'Bakery', 'Packaging', 'Grocery & Sauces', 'Produce', 'Semi-Finished', 'Other'],
    default: 'Other'
  },
  baseUnit: {
    type: String,
    enum: ['ml', 'g', 'pcs'],
    required: true
  },
  purchaseUnit: {
    type: String,
    enum: ['Ltr', 'Kg', 'Box', 'Tray', 'Crate', 'Packet', 'Tin', 'pcs', 'ml', 'g'],
    required: true,
    default: 'Kg'
  },
  conversionFactor: { type: Number, required: true, default: 1000, min: 0.0001 },
  currentStock: { type: Number, required: true, default: 0, min: 0 },
  threshold: { type: Number, required: true, default: 5000, min: 0 },
  maxCapacity: { type: Number, default: 0, min: 0 }, // Optional visual progress bar denominator in baseUnit
  avgCostPerBaseUnit: { type: Number, required: true, default: 0, min: 0 },
  lastPurchaseCostPerBaseUnit: { type: Number, default: 0, min: 0 },
  isSemiFinished: { type: Boolean, default: false, index: true },
  defaultShelfLifeHours: { type: Number, default: 0, min: 0 }, // 0 = non-perishable / no auto-expiry
  auto86Enabled: { type: Boolean, default: true },
  isOutOfStock: { type: Boolean, default: false },
  defaultSupplierId: { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier' },
  lastRestockedAt: { type: Date, default: Date.now }
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});

// Backward-compatible virtual alias for legacy readers (e.g. AI telemetry)
inventorySchema.virtual('quantity').get(function () {
  return this.currentStock;
});

inventorySchema.index({ tenantId: 1, itemName: 1 }, { unique: true });
inventorySchema.index({ tenantId: 1, category: 1 });

module.exports = mongoose.model('Inventory', inventorySchema);
