const mongoose = require('mongoose');

const stockMovementSchema = new mongoose.Schema({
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
  batchId: { type: mongoose.Schema.Types.ObjectId, ref: 'InventoryBatch' },
  movementType: {
    type: String,
    enum: [
      'INWARD',
      'BATCH_PRODUCE_RAW_OUT',
      'BATCH_PRODUCE_SEMI_IN',
      'ORDER_DEDUCT',
      'FALLBACK_DEDUCT',
      'ORDER_CANCELLED_RESTORE',
      'WASTAGE_SPOILED',
      'DAY_END_LEFTOVER_WASTE',
      'DAY_END_CARRY_FORWARD',
      'SHELF_EXPIRY_WASTE',
      'MANUAL_AUDIT_ADJUST'
    ],
    required: true,
    index: true
  },
  quantityDelta: { type: Number, required: true }, // (+) for additions, (-) for deductions
  balanceAfter: { type: Number, required: true, min: 0 },
  costImpact: { type: Number, default: 0 },
  referenceType: {
    type: String,
    enum: ['Order', 'PurchaseInvoice', 'SubRecipe', 'Wastage', 'BlindAudit', 'Manual'],
    default: 'Manual'
  },
  referenceId: { type: mongoose.Schema.Types.ObjectId },
  orderNumber: { type: String, trim: true },
  notes: { type: String, trim: true },
  performedBy: { type: String, trim: true, default: 'System' },
  performedById: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

stockMovementSchema.index({ tenantId: 1, createdAt: -1 });
stockMovementSchema.index({ tenantId: 1, inventoryId: 1, createdAt: -1 });

module.exports = mongoose.model('StockMovement', stockMovementSchema);
