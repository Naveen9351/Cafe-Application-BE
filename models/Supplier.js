const mongoose = require('mongoose');

const supplierSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true
  },
  name: { type: String, required: true, trim: true },
  phone: { type: String, required: true, trim: true },
  category: { type: String, default: 'General Supplies', trim: true },
  gstin: { type: String, trim: true },
  address: { type: String, trim: true },
  currentBalance: { type: Number, default: 0 }, // (+) You Owe Vendor, (-) Advance Paid to Vendor
  totalPurchases: { type: Number, default: 0, min: 0 },
  totalPaid: { type: Number, default: 0, min: 0 },
  lastBillDate: { type: Date },
  settlementHistory: [
    {
      amount: { type: Number, required: true, min: 0.01 },
      paymentMode: {
        type: String,
        enum: ['Cash', 'UPI', 'Bank_Transfer', 'Cheque'],
        default: 'UPI'
      },
      paidAt: { type: Date, default: Date.now },
      referenceNo: { type: String, trim: true },
      notes: { type: String, trim: true },
      recordedBy: { type: String, trim: true }
    }
  ]
}, { timestamps: true });

supplierSchema.index({ tenantId: 1, phone: 1 });
supplierSchema.index({ tenantId: 1, name: 1 });

module.exports = mongoose.model('Supplier', supplierSchema);
