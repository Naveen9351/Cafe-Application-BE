const mongoose = require('mongoose');

const subRecipeSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true
  },
  name: { type: String, required: true, trim: true },
  inventoryItemId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Inventory',
    required: true,
    index: true
  },
  yieldQuantity: { type: Number, required: true, min: 0.0001 },
  yieldUnit: { type: String, enum: ['ml', 'g', 'pcs'], required: true },
  rawIngredients: [
    {
      inventoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Inventory', required: true },
      quantityInBaseUnit: { type: Number, required: true, min: 0.0001 }
    }
  ],
  shelfLifeHours: { type: Number, default: 24, min: 1 }, // Custom expiry set by cafe owner/chef
  weekdayPar: { type: Number, default: 0, min: 0 },
  weekendPar: { type: Number, default: 0, min: 0 },
  notes: { type: String, trim: true }
}, { timestamps: true });

subRecipeSchema.index({ tenantId: 1, name: 1 });

module.exports = mongoose.model('SubRecipe', subRecipeSchema);
