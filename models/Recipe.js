const mongoose = require('mongoose');

const ingredientLineSchema = new mongoose.Schema({
  inventoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Inventory', required: true },
  quantityInBaseUnit: { type: Number, required: true, min: 0.0001 },
  unit: { type: String, enum: ['ml', 'g', 'pcs'], required: true }
}, { _id: false });

const recipeIngredientSchema = new mongoose.Schema({
  inventoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Inventory', required: true },
  quantityInBaseUnit: { type: Number, required: true, min: 0.0001 },
  unit: { type: String, enum: ['ml', 'g', 'pcs'], required: true },
  enableSmartFallback: { type: Boolean, default: false },
  fallbackIngredients: [ingredientLineSchema]
}, { _id: false });

const addonRuleSchema = new mongoose.Schema({
  addonName: { type: String, required: true, trim: true },
  mode: { type: String, enum: ['add', 'replace'], default: 'add' },
  replaceInventoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Inventory' },
  inventoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Inventory', required: true },
  quantityInBaseUnit: { type: Number, required: true, min: 0.0001 },
  unit: { type: String, enum: ['ml', 'g', 'pcs'], required: true }
}, { _id: false });

const recipeSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true
  },
  menuItemId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MenuItem',
    required: true,
    index: true
  },
  variantName: { type: String, default: 'Default', trim: true },
  trackingEnabled: { type: Boolean, default: true },
  auto86Enabled: { type: Boolean, default: true },
  itemType: {
    type: String,
    enum: ['direct_retail', 'recipe'],
    default: 'recipe'
  },
  directInventoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Inventory' },
  directQuantity: { type: Number, default: 1, min: 0.0001 },
  ingredients: [recipeIngredientSchema],
  addonRules: [addonRuleSchema],
  calculatedCost: { type: Number, default: 0, min: 0 },
  notes: { type: String, trim: true }
}, { timestamps: true });

recipeSchema.index({ tenantId: 1, menuItemId: 1, variantName: 1 }, { unique: true });

module.exports = mongoose.model('Recipe', recipeSchema);
