const mongoose = require('mongoose');

const purchaseInvoiceSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true
  },
  supplierId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Supplier',
    required: true,
    index: true
  },
  billNumber: { type: String, trim: true },
  invoiceDate: { type: Date, default: Date.now },
  billImageUrl: { type: String, trim: true },
  ocrConfidence: { type: Number, min: 0, max: 100 },
  entrySource: { type: String, enum: ['manual', 'ocr'], default: 'manual' },
  items: [
    {
      inventoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Inventory', required: true },
      itemName: { type: String, trim: true },
      purchaseQty: { type: Number, required: true, min: 0.0001 },
      purchaseUnit: { type: String, required: true },
      baseQtyAdded: { type: Number, required: true, min: 0.0001 },
      ratePerPurchaseUnit: { type: Number, required: true, min: 0 },
      lineTotal: { type: Number, required: true, min: 0 },
      expiresAt: { type: Date, default: null },
      priceSpikeDetected: { type: Boolean, default: false },
      priceSpikePercent: { type: Number, default: 0 }
    }
  ],
  totalAmount: { type: Number, required: true, min: 0 },
  paymentMode: {
    type: String,
    enum: ['Cash', 'UPI', 'Bank_Transfer', 'Khata', 'Split'],
    default: 'Cash'
  },
  paidAmount: { type: Number, default: 0, min: 0 },
  khataAmount: { type: Number, default: 0 }, // Positive adds to supplier debt, negative indicates advance paid
  hasPriceSpike: { type: Boolean, default: false },
  notes: { type: String, trim: true },
  recordedBy: { type: String, trim: true },
  recordedById: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

purchaseInvoiceSchema.index({ tenantId: 1, createdAt: -1 });

module.exports = mongoose.model('PurchaseInvoice', purchaseInvoiceSchema);
