const Inventory = require('../models/Inventory');
const Recipe = require('../models/Recipe');
const Order = require('../models/Order');
const CartReservation = require('../models/CartReservation');
const MenuItem = require('../models/MenuItem');

/**
 * Resolves the effective Recipe document for a given menuItemId + variantName.
 */
function findMatchingRecipe(recipeMap, menuItemId, variantName) {
  const idStr = String(menuItemId || '');
  const variant = String(variantName || 'Default').trim() || 'Default';
  return (
    recipeMap.get(`${idStr}::${variant}`) ||
    recipeMap.get(`${idStr}::Default`) ||
    recipeMap.get(`${idStr}::__any__`) ||
    null
  );
}

/**
 * Computes ingredient requirements (in base units) for 1 unit of an order/cart item,
 * applying Smart Fallback against virtual stock and any Add-on rules.
 */
function simulateConsumptionForUnit(recipe, virtualStockMap, addons = []) {
  const deductions = [];
  if (!recipe || !recipe.trackingEnabled) return deductions;

  if (recipe.itemType === 'direct_retail' && recipe.directInventoryId) {
    deductions.push({
      inventoryId: String(recipe.directInventoryId),
      qty: Number(recipe.directQuantity) || 1
    });
    return deductions;
  }

  const addonRules = Array.isArray(recipe.addonRules) ? recipe.addonRules : [];
  const selectedAddonNames = new Set(
    (addons || []).map(a => String(a?.name || a || '').trim().toLowerCase()).filter(Boolean)
  );

  // Map replacements keyed by replaceInventoryId
  const replacements = new Map();
  const extraAdds = [];
  for (const rule of addonRules) {
    const ruleName = String(rule.addonName || '').trim().toLowerCase();
    if (!selectedAddonNames.has(ruleName)) continue;
    if (rule.mode === 'replace' && rule.replaceInventoryId) {
      replacements.set(String(rule.replaceInventoryId), {
        inventoryId: String(rule.inventoryId),
        qty: Number(rule.quantityInBaseUnit) || 0
      });
    } else if (rule.mode === 'add') {
      extraAdds.push({
        inventoryId: String(rule.inventoryId),
        qty: Number(rule.quantityInBaseUnit) || 0
      });
    }
  }

  for (const ing of recipe.ingredients || []) {
    const ingId = String(ing.inventoryId);
    if (replacements.has(ingId)) {
      const rep = replacements.get(ingId);
      if (rep.qty > 0) deductions.push(rep);
      continue;
    }

    const needed = Number(ing.quantityInBaseUnit) || 0;
    const avail = virtualStockMap.get(ingId) || 0;
    const hasFallback = ing.enableSmartFallback && Array.isArray(ing.fallbackIngredients) && ing.fallbackIngredients.length > 0;

    if (avail >= needed || !hasFallback) {
      if (needed > 0) deductions.push({ inventoryId: ingId, qty: needed });
    } else {
      for (const fb of ing.fallbackIngredients) {
        const fbQty = Number(fb.quantityInBaseUnit) || 0;
        if (fbQty > 0) {
          deductions.push({ inventoryId: String(fb.inventoryId), qty: fbQty });
        }
      }
    }
  }

  for (const extra of extraAdds) {
    if (extra.qty > 0) deductions.push(extra);
  }

  return deductions;
}

/**
 * Calculates how many portions of `recipe` can be made from `virtualStockMap`,
 * accounting for Pre-Batch + Smart Fallback capacity combined.
 */
function calculateRecipeMaxPortions(recipe, virtualStockMap) {
  if (!recipe || !recipe.trackingEnabled) return null;

  if (recipe.itemType === 'direct_retail') {
    if (!recipe.directInventoryId) return null;
    const stock = Math.max(0, virtualStockMap.get(String(recipe.directInventoryId)) || 0);
    const perUnit = Number(recipe.directQuantity) || 1;
    return Math.floor(stock / perUnit);
  }

  const ingredients = recipe.ingredients || [];
  if (ingredients.length === 0) return null;

  let maxPortions = Infinity;

  for (const ing of ingredients) {
    const needed = Number(ing.quantityInBaseUnit) || 0;
    if (needed <= 0) continue;

    const primaryStock = Math.max(0, virtualStockMap.get(String(ing.inventoryId)) || 0);
    const primaryPortions = Math.floor(primaryStock / needed);

    let fallbackPortions = 0;
    if (ing.enableSmartFallback && Array.isArray(ing.fallbackIngredients) && ing.fallbackIngredients.length > 0) {
      let fbCap = Infinity;
      for (const fb of ing.fallbackIngredients) {
        const fbNeeded = Number(fb.quantityInBaseUnit) || 0;
        if (fbNeeded <= 0) continue;
        const fbStock = Math.max(0, virtualStockMap.get(String(fb.inventoryId)) || 0);
        const cap = Math.floor(fbStock / fbNeeded);
        if (cap < fbCap) fbCap = cap;
      }
      fallbackPortions = fbCap === Infinity ? 0 : fbCap;
    }

    const totalIngredientPortions = primaryPortions + fallbackPortions;
    if (totalIngredientPortions < maxPortions) {
      maxPortions = totalIngredientPortions;
    }
  }

  return maxPortions === Infinity ? null : Math.max(0, maxPortions);
}

/**
 * Computes real-time availability for every tracked MenuItem & Variant of a tenant.
 * Accounts for: Shelf Stock - Active QR Cart Holds - Pending Unaccepted Orders.
 * @param {string|ObjectId} tenantId
 * @param {{ excludeSessionId?: string }} options
 */
async function computeTenantMenuAvailability(tenantId, options = {}) {
  const { excludeSessionId = null } = options;
  if (!tenantId) return { items: {}, virtualStock: {} };

  const now = new Date();

  const [inventories, recipes, activeHolds, pendingOrders] = await Promise.all([
    Inventory.find({ tenantId }).select('_id currentStock auto86Enabled isOutOfStock threshold itemName baseUnit').lean(),
    Recipe.find({ tenantId, trackingEnabled: true }).lean(),
    CartReservation.find({ tenantId, expiresAt: { $gt: now } }).lean(),
    Order.find({
      tenantId,
      status: 'pending',
      'items.inventoryDeducted': false
    }).select('items').lean()
  ]);

  if (recipes.length === 0) {
    return { items: {}, virtualStock: {}, lowStockIngredients: [] };
  }

  const virtualStock = new Map();
  const invById = new Map();
  for (const inv of inventories) {
    const id = String(inv._id);
    virtualStock.set(id, Math.max(0, Number(inv.currentStock) || 0));
    invById.set(id, inv);
  }

  const recipeMap = new Map();
  const menuIdsWithRecipes = new Set();
  for (const r of recipes) {
    const mId = String(r.menuItemId);
    const vName = String(r.variantName || 'Default').trim() || 'Default';
    recipeMap.set(`${mId}::${vName}`, r);
    if (!recipeMap.has(`${mId}::__any__`)) {
      recipeMap.set(`${mId}::__any__`, r);
    }
    menuIdsWithRecipes.add(mId);
  }

  const applyVirtualReservation = (menuItemId, variantName, qty, addons) => {
    const recipe = findMatchingRecipe(recipeMap, menuItemId, variantName);
    if (!recipe) return;
    const count = Math.max(1, Number(qty) || 1);
    for (let u = 0; u < count; u++) {
      const cuts = simulateConsumptionForUnit(recipe, virtualStock, addons);
      for (const cut of cuts) {
        const cur = virtualStock.get(cut.inventoryId) || 0;
        virtualStock.set(cut.inventoryId, Math.max(0, cur - cut.qty));
      }
    }
  };

  // Subtract Pending Orders (unaccepted QR orders) first
  for (const ord of pendingOrders) {
    for (const item of ord.items || []) {
      if (item.inventoryDeducted || !item.item) continue;
      applyVirtualReservation(item.item, item.variant?.name, item.quantity, item.addons);
    }
  }

  // Subtract Active Cart Reservations (optionally excluding the caller's own session so they see what they can keep)
  for (const hold of activeHolds) {
    if (excludeSessionId && hold.sessionId === excludeSessionId) continue;
    applyVirtualReservation(hold.menuItemId, hold.variantName, hold.quantity, hold.addons);
  }

  // Build dish & variant availability map
  const itemsAvailability = {};
  for (const r of recipes) {
    const mId = String(r.menuItemId);
    const vName = String(r.variantName || 'Default').trim() || 'Default';
    const maxPortions = calculateRecipeMaxPortions(r, virtualStock);
    const auto86 = r.auto86Enabled !== false;
    const isSoldOut = auto86 && maxPortions !== null && maxPortions <= 0;

    if (!itemsAvailability[mId]) {
      itemsAvailability[mId] = {
        menuItemId: mId,
        trackingEnabled: true,
        auto86Enabled: auto86,
        maxPortions: maxPortions,
        isOutOfStock: isSoldOut,
        variants: {}
      };
    }

    itemsAvailability[mId].variants[vName] = {
      maxPortions,
      isOutOfStock: isSoldOut,
      auto86Enabled: auto86
    };

    // For multi-variant dishes, dish-level is out-of-stock only if ALL tracked variants are out-of-stock,
    // and dish-level maxPortions reflects the maximum available across its variants.
    const curDish = itemsAvailability[mId];
    if (vName !== 'Default') {
      const variantVals = Object.values(curDish.variants);
      curDish.isOutOfStock = variantVals.every(v => v.isOutOfStock);
      const numericMaxes = variantVals.map(v => v.maxPortions).filter(v => v !== null);
      curDish.maxPortions = numericMaxes.length > 0 ? Math.max(...numericMaxes) : null;
    }
  }

  const virtualStockObj = {};
  for (const [k, v] of virtualStock.entries()) {
    virtualStockObj[k] = v;
  }

  return { items: itemsAvailability, virtualStock: virtualStockObj };
}

/**
 * Syncs `Inventory.isOutOfStock` and broadcasts real-time availability updates via Socket.io
 * so POS, KDS, and Customer QR menus lock/unlock items within 1 second.
 */
async function syncAndBroadcastAvailability(tenantId) {
  if (!tenantId) return null;
  const tStr = String(tenantId);

  const inventories = await Inventory.find({ tenantId }).select('_id currentStock auto86Enabled isOutOfStock').lean();
  const bulkUpdates = [];
  const newlyLockedIds = [];
  const newlyRestoredIds = [];

  for (const inv of inventories) {
    const shouldBeOut = (Number(inv.currentStock) || 0) <= 0;
    if (Boolean(inv.isOutOfStock) !== shouldBeOut) {
      bulkUpdates.push({
        updateOne: {
          filter: { _id: inv._id },
          update: { $set: { isOutOfStock: shouldBeOut } }
        }
      });
      if (shouldBeOut) newlyLockedIds.push(String(inv._id));
      else newlyRestoredIds.push(String(inv._id));
    }
  }

  if (bulkUpdates.length > 0) {
    await Inventory.bulkWrite(bulkUpdates, { ordered: false });
  }

  const availability = await computeTenantMenuAvailability(tenantId);

  if (global.io) {
    global.io.to(tStr).emit('stock:availability_changed', {
      tenantId: tStr,
      availability: availability.items,
      updatedAt: new Date().toISOString()
    });

    if (newlyLockedIds.length > 0) {
      global.io.to(tStr).emit('stock:zero_locked', {
        tenantId: tStr,
        inventoryIds: newlyLockedIds,
        availability: availability.items
      });
    }

    if (newlyRestoredIds.length > 0) {
      global.io.to(tStr).emit('stock:restored', {
        tenantId: tStr,
        inventoryIds: newlyRestoredIds,
        availability: availability.items
      });
    }
  }

  // Also ensure MenuItems stay synced cleanly via non-destructive stock flag if needed
  const menuUpdates = [];
  for (const [mId, info] of Object.entries(availability.items)) {
    menuUpdates.push({
      updateOne: {
        filter: { _id: mId, tenantId },
        update: { $set: { isStockOut: Boolean(info.isOutOfStock) } }
      }
    });
  }
  if (menuUpdates.length > 0) {
    await MenuItem.bulkWrite(menuUpdates, { ordered: false }).catch(() => {});
  }

  return availability;
}

module.exports = {
  findMatchingRecipe,
  simulateConsumptionForUnit,
  calculateRecipeMaxPortions,
  computeTenantMenuAvailability,
  syncAndBroadcastAvailability
};
