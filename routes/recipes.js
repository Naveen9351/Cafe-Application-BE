const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const auth = require('../middleware/auth');
const checkRole = require('../middleware/checkRole');
const Recipe = require('../models/Recipe');
const Inventory = require('../models/Inventory');
const { roundCurrency } = require('../utils/unitConverter');
const { syncAndBroadcastAvailability } = require('../utils/availabilityEngine');

function resolveTenantId(req) {
  return req.tenantId || req.user?.tenantId?._id || req.user?.tenantId || req.body?.tenantId || req.query?.tenantId;
}

/**
 * Computes total production cost of a Recipe document from current Inventory costs.
 */
async function computeRecipeCost(tenantId, recipePayload) {
  const invIds = new Set();
  if (recipePayload.directInventoryId) invIds.add(String(recipePayload.directInventoryId));
  for (const ing of recipePayload.ingredients || []) {
    if (ing.inventoryId) invIds.add(String(ing.inventoryId));
  }
  if (invIds.size === 0) return 0;

  const invDocs = await Inventory.find({ _id: { $in: Array.from(invIds) }, tenantId })
    .select('avgCostPerBaseUnit')
    .lean();
  const costMap = new Map(invDocs.map(d => [String(d._id), Number(d.avgCostPerBaseUnit) || 0]));

  if (recipePayload.itemType === 'direct_retail' && recipePayload.directInventoryId) {
    const unitCost = costMap.get(String(recipePayload.directInventoryId)) || 0;
    return roundCurrency(unitCost * (Number(recipePayload.directQuantity) || 1));
  }

  let total = 0;
  for (const ing of recipePayload.ingredients || []) {
    const unitCost = costMap.get(String(ing.inventoryId)) || 0;
    total += unitCost * (Number(ing.quantityInBaseUnit) || 0);
  }
  return roundCurrency(total);
}

/**
 * GET /api/recipes/:menuItemId
 * Fetch all variant recipes for a dish.
 */
router.get('/:menuItemId', auth, async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    if (!mongoose.Types.ObjectId.isValid(req.params.menuItemId)) {
      return res.status(400).json({ error: 'Invalid menuItemId' });
    }

    const recipes = await Recipe.find({ tenantId, menuItemId: req.params.menuItemId })
      .populate('directInventoryId', 'itemName baseUnit avgCostPerBaseUnit currentStock isSemiFinished')
      .populate('ingredients.inventoryId', 'itemName baseUnit avgCostPerBaseUnit currentStock isSemiFinished')
      .populate('ingredients.fallbackIngredients.inventoryId', 'itemName baseUnit avgCostPerBaseUnit currentStock')
      .populate('addonRules.inventoryId', 'itemName baseUnit avgCostPerBaseUnit')
      .populate('addonRules.replaceInventoryId', 'itemName baseUnit')
      .lean();

    res.json({ success: true, recipes });
  } catch (err) {
    console.error('GET /api/recipes/:menuItemId error:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/recipes
 * Save or update recipe BOM for a specific dish variant (e.g. 'Default', '8 inch (Personal)', '12 inch (Sharing)').
 */
router.post('/', auth, checkRole(['admin', 'manager']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const {
      menuItemId,
      variantName = 'Default',
      trackingEnabled = true,
      auto86Enabled = true,
      itemType = 'recipe',
      directInventoryId = null,
      directQuantity = 1,
      ingredients = [],
      addonRules = [],
      notes = ''
    } = req.body;

    if (!mongoose.Types.ObjectId.isValid(menuItemId)) {
      return res.status(400).json({ error: 'Valid menuItemId is required' });
    }

    const cleanVariant = String(variantName || 'Default').trim() || 'Default';
    const cleanIngredients = (ingredients || []).filter(i => i.inventoryId && Number(i.quantityInBaseUnit) > 0);
    const cleanAddons = (addonRules || []).filter(a => a.addonName && a.inventoryId && Number(a.quantityInBaseUnit) > 0);

    const calculatedCost = await computeRecipeCost(tenantId, {
      itemType,
      directInventoryId,
      directQuantity,
      ingredients: cleanIngredients
    });

    const recipe = await Recipe.findOneAndUpdate(
      { tenantId, menuItemId, variantName: cleanVariant },
      {
        $set: {
          trackingEnabled: Boolean(trackingEnabled),
          auto86Enabled: auto86Enabled !== false,
          itemType,
          directInventoryId: itemType === 'direct_retail' && mongoose.Types.ObjectId.isValid(directInventoryId) ? directInventoryId : null,
          directQuantity: Math.max(0.0001, Number(directQuantity) || 1),
          ingredients: cleanIngredients,
          addonRules: cleanAddons,
          calculatedCost,
          notes
        }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    await syncAndBroadcastAvailability(tenantId);
    res.json({ success: true, recipe });
  } catch (err) {
    console.error('POST /api/recipes error:', err);
    res.status(500).json({ error: err.message || 'Failed to save recipe' });
  }
});

/**
 * POST /api/recipes/bulk
 * Saves all variants + addon rules for a menu item in one request (used by AdminPanel Menu Drawer).
 */
router.post('/bulk', auth, checkRole(['admin', 'manager']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const { menuItemId, variants = [] } = req.body;
    if (!mongoose.Types.ObjectId.isValid(menuItemId)) {
      return res.status(400).json({ error: 'Valid menuItemId is required' });
    }

    const saved = [];
    const activeVariantNames = [];

    for (const v of variants) {
      const cleanVariant = String(v.variantName || 'Default').trim() || 'Default';
      activeVariantNames.push(cleanVariant);

      const cleanIngredients = (v.ingredients || []).filter(i => i.inventoryId && Number(i.quantityInBaseUnit) > 0);
      const cleanAddons = (v.addonRules || []).filter(a => a.addonName && a.inventoryId && Number(a.quantityInBaseUnit) > 0);

      const calculatedCost = await computeRecipeCost(tenantId, {
        itemType: v.itemType || 'recipe',
        directInventoryId: v.directInventoryId,
        directQuantity: v.directQuantity || 1,
        ingredients: cleanIngredients
      });

      const doc = await Recipe.findOneAndUpdate(
        { tenantId, menuItemId, variantName: cleanVariant },
        {
          $set: {
            trackingEnabled: Boolean(v.trackingEnabled),
            auto86Enabled: v.auto86Enabled !== false,
            itemType: v.itemType || 'recipe',
            directInventoryId: v.itemType === 'direct_retail' && mongoose.Types.ObjectId.isValid(v.directInventoryId) ? v.directInventoryId : null,
            directQuantity: Math.max(0.0001, Number(v.directQuantity) || 1),
            ingredients: cleanIngredients,
            addonRules: cleanAddons,
            calculatedCost,
            notes: v.notes || ''
          }
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
      saved.push(doc);
    }

    if (activeVariantNames.length > 0) {
      await Recipe.deleteMany({
        tenantId,
        menuItemId,
        variantName: { $nin: activeVariantNames }
      });
    }

    await syncAndBroadcastAvailability(tenantId);
    res.json({ success: true, recipes: saved });
  } catch (err) {
    console.error('POST /api/recipes/bulk error:', err);
    res.status(500).json({ error: err.message || 'Failed to save recipes' });
  }
});

router.delete('/:id', auth, checkRole(['admin', 'manager']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    await Recipe.deleteOne({ _id: req.params.id, tenantId });
    await syncAndBroadcastAvailability(tenantId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
