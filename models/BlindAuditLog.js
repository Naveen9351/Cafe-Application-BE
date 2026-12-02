const mongoose = require('mongoose');

const blindAuditLogSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true
  },
  auditDate: { type: Date, default: Date.now },
  submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  submittedByName: { type: String, required: true, trim: true },
  items: [
    {
      inventoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Inventory', required: true },
      itemName: { type: String, required: true },
      baseUnit: { type: String, required: true },
      systemExpectedQty: { type: Number, required: true },
      actualCountedQty: { type: Number, required: true, min: 0 },
      varianceQty: { type: Number, required: true }, // actual - expected
      avgCostPerBaseUnit: { type: Number, required: true, default: 0 },
      varianceValue: { type: Number, required: true, default: 0 }
    }
  ],
  totalShortageLoss: { type: Number, default: 0 },
  totalSurplusValue: { type: Number, default: 0 },
  notes: { type: String, trim: true }
}, { timestamps: true });

blindAuditLogSchema.index({ tenantId: 1, createdAt: -1 });

module.exports = mongoose.model('BlindAuditLog', blindAuditLogSchema);
