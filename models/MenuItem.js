const mongoose = require('mongoose');

const menuItemSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true
  },
  name: { type: String, required: true, trim: true },
  description: { type: String, trim: true },
  price: { type: Number, required: true, min: 0 },
  category: { type: String, default: 'general', index: true },
  categoryId: { type: String, trim: true, index: true },
  image: { type: String, required: true }, // Cloudinary URL or safe fallback
  imageHash: { type: String, trim: true, index: true }, // SHA-256 content hash for Cloudinary deduplication
  imagePublicId: { type: String, trim: true, index: true }, // Cloudinary public_id for safe ref-counted cleanup
  isVeg: { type: Boolean, default: true },
  isAvailable: { type: Boolean, default: true },
  isStockOut: { type: Boolean, default: false }, // Auto-86 real-time stock lock (separate from owner's manual isAvailable toggle)
  isOpenMenu: { type: Boolean, default: false }, // Open Menu: Hidden from customer QR menu, only visible to restaurant owner / POS cashier (e.g. cigarettes, off-menu items)
  isPosOnly: { type: Boolean, default: false }, // Backward-compatible alias for isOpenMenu
  shiftAvailability: { type: String, enum: ['all_day', 'day_only', 'night_only'], default: 'all_day', index: true }, // Shift availability: All Day, Day Only, or Night Only
  isNightMenu: { type: Boolean, default: false }, // Backward-compatible night tag
  nightPrice: { type: Number }, // Optional custom night price override
  discount: {
    isDiscounted: { type: Boolean, default: false },
    type: { type: String, enum: ['percentage', 'amount'], default: 'percentage' },
    value: { type: Number, default: 0, min: 0 }
  },
  preparationTime: { type: Number, default: 15 }, // Minutes
  taxRate: { type: Number, default: 0 }, // Specific item tax override
  variants: [
    {
      name: { type: String, required: true },
      price: { type: Number, required: true }
    }
  ],
  addons: [
    {
      name: { type: String, required: true },
      price: { type: Number, default: 0 }
    }
  ],
  recipe: [
    {
      inventoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Inventory', required: true },
      quantity: { type: Number, required: true }
    }
  ],
  createdAt: { type: Date, default: Date.now }
});

// Composite indexes for fast tenant menu queries
menuItemSchema.index({ tenantId: 1, isAvailable: 1, category: 1 });
menuItemSchema.index({ tenantId: 1, isAvailable: 1, categoryId: 1 });
menuItemSchema.index({ tenantId: 1, name: 1 });

module.exports = mongoose.model('MenuItem', menuItemSchema);
