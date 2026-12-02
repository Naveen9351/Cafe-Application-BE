const mongoose = require('mongoose');

const wastageSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true
  },
  inventoryId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Inventory',
    required: true,
    index: true
  },
  menuItemId: { type: mongoose.Schema.Types.ObjectId, ref: 'MenuItem' },
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order' },
  orderNumber: { type: String, trim: true },
  batchId: { type: mongoose.Schema.Types.ObjectId, ref: 'InventoryBatch' },
  sourceTag: {
    type: String,
    enum: ['cancelled_order', 'prep_leftover', 'kitchen_accident', 'shelf_expiry'],
    required: true,
    default: 'kitchen_accident',
    index: true
  },
  quantity: { type: Number, required: true, min: 0.0001 },
  unit: { type: String, enum: ['ml', 'g', 'pcs'], required: true, default: 'pcs' },
  costLost: { type: Number, required: true, default: 0, min: 0 },
  reason: { type: String, required: true, trim: true },
  loggedBy: { type: String, trim: true, default: 'Staff' },
  loggedById: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

wastageSchema.index({ tenantId: 1, createdAt: -1 });
wastageSchema.index({ tenantId: 1, sourceTag: 1, createdAt: -1 });

module.exports = mongoose.model('Wastage', wastageSchema);
