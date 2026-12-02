const mongoose = require('mongoose');

const inventoryBatchSchema = new mongoose.Schema({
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
  batchCode: { type: String, required: true, trim: true },
  source: {
    type: String,
    enum: ['inward', 'sub_recipe', 'carry_forward', 'manual'],
    default: 'inward'
  },
  subRecipeId: { type: mongoose.Schema.Types.ObjectId, ref: 'SubRecipe' },
  purchaseInvoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseInvoice' },
  initialQty: { type: Number, required: true, min: 0 },
  remainingQty: { type: Number, required: true, min: 0 },
  costPerBaseUnit: { type: Number, required: true, default: 0, min: 0 },
  producedAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, default: null, index: true },
  status: {
    type: String,
    enum: ['active', 'exhausted', 'expired', 'reconciled'],
    default: 'active',
    index: true
  },
  notes: { type: String, trim: true },
  createdBy: { type: String, trim: true }
}, { timestamps: true });

inventoryBatchSchema.index({ tenantId: 1, inventoryId: 1, status: 1, producedAt: 1 });

module.exports = mongoose.model('InventoryBatch', inventoryBatchSchema);
