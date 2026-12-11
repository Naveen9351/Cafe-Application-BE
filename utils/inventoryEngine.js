const Inventory = require('../models/Inventory');
const InventoryBatch = require('../models/InventoryBatch');
const SubRecipe = require('../models/SubRecipe');
const Recipe = require('../models/Recipe');
const Supplier = require('../models/Supplier');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const Wastage = require('../models/Wastage');
const StockMovement = require('../models/StockMovement');
const CartReservation = require('../models/CartReservation');
const BlindAuditLog = require('../models/BlindAuditLog');
const Customer = require('../models/Customer');
const { withOptionalTransaction } = require('./dbSessionHelper');
const {
  normalizeUnit,
  resolveConversionFactor,
  toBaseUnit,
  roundCurrency
} = require('./unitConverter');
const {
  findMatchingRecipe,
  syncAndBroadcastAvailability
} = require('./availabilityEngine');

function generateBatchCode(prefix = 'BAT') {
  const d = new Date();
  const yy = String(d.getFullYear()).slice(-2);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `${prefix}-${yy}${mm}${dd}-${rand}`;
}

function addHoursToDate(date, hours) {
  const hrs = Number(hours) || 0;
  if (hrs <= 0) return null;
  return new Date(date.getTime() + hrs * 60 * 60 * 1000);
}

/**
 * Deducts `qtyNeeded` (in baseUnit) from `Inventory` using FIFO batches first,
 * then updates `Inventory.currentStock` and returns exact batch snapshot for restore/audit.
 */
async function deductFromInventoryFIFO({
  tenantId,
  inventoryId,
  qtyNeeded,
  movementType = 'ORDER_DEDUCT',
  referenceType = 'Order',
  referenceId = null,
  orderNumber = null,
  notes = '',
  performedBy = 'System',
  performedById = null,
  strictPositive = false,
  session = null
}) {
  const qty = Number(qtyNeeded) || 0;
  if (qty <= 0) return { snapshots: [], totalCost: 0 };

  const invQuery = Inventory.findOne({ _id: inventoryId, tenantId });
  if (session) invQuery.session(session);
  const inv = await invQuery;
  if (!inv) return { snapshots: [], totalCost: 0 };

  if (strictPositive && (Number(inv.currentStock) || 0) < qty) {
    const err = new Error(`Insufficient stock for ${inv.itemName}`);
    err.statusCode = 409;
    throw err;
  }

  const batchQuery = InventoryBatch.find({
    tenantId,
    inventoryId: inv._id,
    status: 'active',
    remainingQty: { $gt: 0 }
  }).sort({ expiresAt: 1, producedAt: 1 });
  if (session) batchQuery.session(session);
  const batches = await batchQuery;

  let remainingToCut = qty;
  const snapshots = [];
  let totalCost = 0;

  for (const batch of batches) {
    if (remainingToCut <= 0) break;
    const take = Math.min(Number(batch.remainingQty) || 0, remainingToCut);
    if (take <= 0) continue;

    batch.remainingQty = Math.max(0, Math.round((batch.remainingQty - take) * 10000) / 10000);
    if (batch.remainingQty <= 0.0001) {
      batch.remainingQty = 0;
      batch.status = 'exhausted';
    }
    await batch.save(session ? { session } : undefined);

    const unitCost = Number(batch.costPerBaseUnit) || Number(inv.avgCostPerBaseUnit) || 0;
    const cutCost = roundCurrency(take * unitCost);
    totalCost = roundCurrency(totalCost + cutCost);

    snapshots.push({
      inventoryId: inv._id,
      batchId: batch._id,
      quantity: take,
      costPerBaseUnit: unitCost
    });

    remainingToCut = Math.round((remainingToCut - take) * 10000) / 10000;
  }

  // If no batch covered the remainder (e.g. opening stock or unbatched item), deduct from aggregate
  if (remainingToCut > 0) {
    const unitCost = Number(inv.avgCostPerBaseUnit) || 0;
    const actualAvailableTake = Math.min(remainingToCut, Math.max(0, Number(inv.currentStock) || 0));
    const cutCost = roundCurrency(actualAvailableTake * unitCost);
    totalCost = roundCurrency(totalCost + cutCost);

    if (actualAvailableTake > 0) {
      snapshots.push({
        inventoryId: inv._id,
        batchId: null,
        quantity: actualAvailableTake,
        costPerBaseUnit: unitCost
      });
    }
  }

  const totalActualCut = snapshots.reduce((s, x) => s + x.quantity, 0);
  const newStock = Math.max(0, Math.round(((Number(inv.currentStock) || 0) - qty) * 10000) / 10000);
  inv.currentStock = newStock;
  inv.isOutOfStock = newStock <= 0;
  await inv.save(session ? { session } : undefined);

  if (totalActualCut > 0 || qty > 0) {
    await StockMovement.create([{
      tenantId,
      inventoryId: inv._id,
      batchId: snapshots[0]?.batchId || null,
      movementType,
      quantityDelta: -Math.round((totalActualCut || qty) * 10000) / 10000,
      balanceAfter: newStock,
      costImpact: -totalCost,
      referenceType,
      referenceId,
      orderNumber,
      notes,
      performedBy,
      performedById
    }], session ? { session } : undefined);
  }

  return { snapshots, totalCost };
}

/**
 * Resolves exact per-unit recipe lines (with Smart Fallback & Add-ons) and deducts
 * inventory ONLY for order items with `inventoryDeducted === false`.
 * Safe to invoke multiple times on the same order (idempotent per item).
 */
async function deductOrderInventoryIfNeeded(orderDoc, options = {}) {
  if (!orderDoc || !Array.isArray(orderDoc.items) || orderDoc.items.length === 0) {
    return { deductedAny: false };
  }

  const {
    actorName = 'System',
    actorId = null,
    sessionId = null
  } = options;

  const tenantId = orderDoc.tenantId;
  const itemIds = orderDoc.items.map(i => i.item).filter(Boolean);
  if (itemIds.length === 0) return { deductedAny: false };

  const result = await withOptionalTransaction(async (session) => {
    const recipesQuery = Recipe.find({
      tenantId,
      menuItemId: { $in: itemIds },
      trackingEnabled: true
    });
    if (session) recipesQuery.session(session);
    const recipes = await recipesQuery.lean();

    if (recipes.length === 0) {
      return { deductedAny: false };
    }

    const recipeMap = new Map();
    for (const r of recipes) {
      const mId = String(r.menuItemId);
      const vName = String(r.variantName || 'Default').trim() || 'Default';
      recipeMap.set(`${mId}::${vName}`, r);
      if (!recipeMap.has(`${mId}::__any__`)) recipeMap.set(`${mId}::__any__`, r);
    }

    let deductedAny = false;

    for (const orderItem of orderDoc.items) {
      if (orderItem.inventoryDeducted) continue;
      if (!orderItem.item) {
        orderItem.inventoryDeducted = true;
        continue;
      }

      const recipe = findMatchingRecipe(recipeMap, orderItem.item, orderItem.variant?.name);
      if (!recipe) {
        orderItem.inventoryDeducted = true;
        continue;
      }

      const qtyOrdered = Math.max(1, Number(orderItem.quantity) || 1);
      const itemSnapshots = [];

      if (recipe.itemType === 'direct_retail' && recipe.directInventoryId) {
        const totalNeed = (Number(recipe.directQuantity) || 1) * qtyOrdered;
        const res = await deductFromInventoryFIFO({
          tenantId,
          inventoryId: recipe.directInventoryId,
          qtyNeeded: totalNeed,
          movementType: 'ORDER_DEDUCT',
          referenceType: 'Order',
          referenceId: orderDoc._id,
          orderNumber: orderDoc.orderNumber,
          notes: `Direct retail sale: ${orderItem.name} x${qtyOrdered}`,
          performedBy: actorName,
          performedById: actorId,
          session
        });
        for (const s of res.snapshots) {
          itemSnapshots.push({ ...s, usedFallback: false });
        }
      } else {
        const addonRules = Array.isArray(recipe.addonRules) ? recipe.addonRules : [];
        const selectedAddons = new Set(
          (orderItem.addons || []).map(a => String(a?.name || a || '').trim().toLowerCase()).filter(Boolean)
        );
        const replacements = new Map();
        const extraAdds = [];

        for (const rule of addonRules) {
          const ruleName = String(rule.addonName || '').trim().toLowerCase();
          if (!selectedAddons.has(ruleName)) continue;
          if (rule.mode === 'replace' && rule.replaceInventoryId) {
            replacements.set(String(rule.replaceInventoryId), {
              inventoryId: rule.inventoryId,
              qty: Number(rule.quantityInBaseUnit) || 0
            });
          } else if (rule.mode === 'add') {
            extraAdds.push({
              inventoryId: rule.inventoryId,
              qty: Number(rule.quantityInBaseUnit) || 0
            });
          }
        }

        // Process per unit ordered so Smart Fallback splits cleanly if e.g. 1 Dough Base left & 2 Pizzas ordered
        for (let u = 0; u < qtyOrdered; u++) {
          for (const ing of recipe.ingredients || []) {
            const ingIdStr = String(ing.inventoryId);
            if (replacements.has(ingIdStr)) {
              const rep = replacements.get(ingIdStr);
              const res = await deductFromInventoryFIFO({
                tenantId,
                inventoryId: rep.inventoryId,
                qtyNeeded: rep.qty,
                movementType: 'ORDER_DEDUCT',
                referenceType: 'Order',
                referenceId: orderDoc._id,
                orderNumber: orderDoc.orderNumber,
                notes: `Order ${orderDoc.orderNumber || ''} add-on replacement for ${orderItem.name}`,
                performedBy: actorName,
                performedById: actorId,
                session
              });
              for (const s of res.snapshots) itemSnapshots.push({ ...s, usedFallback: false });
              continue;
            }

            const need = Number(ing.quantityInBaseUnit) || 0;
            const hasFallback = ing.enableSmartFallback && Array.isArray(ing.fallbackIngredients) && ing.fallbackIngredients.length > 0;

            let useFallbackNow = false;
            if (hasFallback) {
              const invCheckQ = Inventory.findOne({ _id: ing.inventoryId, tenantId }).select('currentStock');
              if (session) invCheckQ.session(session);
              const invDoc = await invCheckQ.lean();
              if (!invDoc || (Number(invDoc.currentStock) || 0) < need) {
                useFallbackNow = true;
              }
            }

            if (useFallbackNow) {
              for (const fb of ing.fallbackIngredients) {
                const res = await deductFromInventoryFIFO({
                  tenantId,
                  inventoryId: fb.inventoryId,
                  qtyNeeded: fb.quantityInBaseUnit,
                  movementType: 'FALLBACK_DEDUCT',
                  referenceType: 'Order',
                  referenceId: orderDoc._id,
                  orderNumber: orderDoc.orderNumber,
                  notes: `Smart Fallback for ${orderItem.name} (pre-batch depleted)`,
                  performedBy: actorName,
                  performedById: actorId,
                  session
                });
                for (const s of res.snapshots) itemSnapshots.push({ ...s, usedFallback: true });
              }
            } else {
              const res = await deductFromInventoryFIFO({
                tenantId,
                inventoryId: ing.inventoryId,
                qtyNeeded: need,
                movementType: 'ORDER_DEDUCT',
                referenceType: 'Order',
                referenceId: orderDoc._id,
                orderNumber: orderDoc.orderNumber,
                notes: `Order ${orderDoc.orderNumber || ''}: ${orderItem.name}`,
                performedBy: actorName,
                performedById: actorId,
                session
              });
              for (const s of res.snapshots) itemSnapshots.push({ ...s, usedFallback: false });
            }
          }

          for (const extra of extraAdds) {
            const res = await deductFromInventoryFIFO({
              tenantId,
              inventoryId: extra.inventoryId,
              qtyNeeded: extra.qty,
              movementType: 'ORDER_DEDUCT',
              referenceType: 'Order',
              referenceId: orderDoc._id,
              orderNumber: orderDoc.orderNumber,
              notes: `Add-on for ${orderItem.name}`,
              performedBy: actorName,
              performedById: actorId,
              session
            });
            for (const s of res.snapshots) itemSnapshots.push({ ...s, usedFallback: false });
          }
        }
      }

      // Merge identical snapshot lines for compact storage
      const mergedMap = new Map();
      for (const snap of itemSnapshots) {
        const key = `${snap.inventoryId}::${snap.batchId || 'none'}::${snap.usedFallback}`;
        const existing = mergedMap.get(key);
        if (existing) {
          existing.quantity = Math.round((existing.quantity + snap.quantity) * 10000) / 10000;
        } else {
          mergedMap.set(key, { ...snap });
        }
      }

      orderItem.deductionSnapshot = Array.from(mergedMap.values());
      orderItem.inventoryDeducted = true;
      deductedAny = true;
    }

    if (deductedAny) {
      await orderDoc.save(session ? { session } : undefined);
    }

    // Clear matching cart reservation if sessionId provided
    if (sessionId) {
      await CartReservation.deleteMany({ tenantId, sessionId }, session ? { session } : undefined);
    }

    return { deductedAny };
  });

  // Broadcast live stock updates outside transaction
  await syncAndBroadcastAvailability(tenantId);
  return result;
}

/**
 * Restores or logs wastage for a single order item's deductionSnapshot.
 * Shared helper used by both full-order cancel and POS item removal.
 */
async function applyDispositionToOrderItem({
  tenantId,
  orderId,
  orderNumber,
  orderItem,
  action, // 'RESTORE' | 'WASTAGE'
  reason = '',
  actorName = 'Staff',
  actorId = null,
  session = null
}) {
  if (!orderItem.inventoryDeducted) {
    orderItem.itemCancelDisposition = 'none';
    return { restoredCount: 0, wastedCost: 0 };
  }

  const snapshots = Array.isArray(orderItem.deductionSnapshot) ? orderItem.deductionSnapshot : [];
  if (snapshots.length === 0) {
    orderItem.itemCancelDisposition = action === 'RESTORE' ? 'restored' : 'wasted';
    return { restoredCount: 0, wastedCost: 0 };
  }

  if (action === 'RESTORE') {
    for (const snap of snapshots) {
      const qty = Number(snap.quantity) || 0;
      if (qty <= 0 || !snap.inventoryId) continue;

      if (snap.batchId) {
        const bQuery = InventoryBatch.findOne({ _id: snap.batchId, tenantId });
        if (session) bQuery.session(session);
        const batch = await bQuery;
        if (batch) {
          batch.remainingQty = Math.round((batch.remainingQty + qty) * 10000) / 10000;
          if (batch.remainingQty > 0 && batch.status === 'exhausted') {
            batch.status = 'active';
          }
          await batch.save(session ? { session } : undefined);
        }
      }

      const invQ = Inventory.findOne({ _id: snap.inventoryId, tenantId });
      if (session) invQ.session(session);
      const inv = await invQ;
      if (inv) {
        inv.currentStock = Math.round(((Number(inv.currentStock) || 0) + qty) * 10000) / 10000;
        inv.isOutOfStock = inv.currentStock <= 0;
        await inv.save(session ? { session } : undefined);

        await StockMovement.create([{
          tenantId,
          inventoryId: inv._id,
          batchId: snap.batchId || null,
          movementType: 'ORDER_CANCELLED_RESTORE',
          quantityDelta: qty,
          balanceAfter: inv.currentStock,
          costImpact: roundCurrency(qty * (Number(snap.costPerBaseUnit) || Number(inv.avgCostPerBaseUnit) || 0)),
          referenceType: 'Order',
          referenceId: orderId,
          orderNumber,
          notes: reason || `Restored from cancelled item: ${orderItem.name}`,
          performedBy: actorName,
          performedById: actorId
        }], session ? { session } : undefined);
      }
    }

    orderItem.itemCancelDisposition = 'restored';
    return { restoredCount: 1, wastedCost: 0 };
  }

  // WASTAGE disposition: stock remains deducted, log financial loss per ingredient snapshot
  let totalItemWasteCost = 0;
  for (const snap of snapshots) {
    const qty = Number(snap.quantity) || 0;
    if (qty <= 0 || !snap.inventoryId) continue;

    const invQ = Inventory.findOne({ _id: snap.inventoryId, tenantId }).select('baseUnit avgCostPerBaseUnit currentStock');
    if (session) invQ.session(session);
    const inv = await invQ.lean();

    const unitCost = Number(snap.costPerBaseUnit) || Number(inv?.avgCostPerBaseUnit) || 0;
    const costLost = roundCurrency(qty * unitCost);
    totalItemWasteCost = roundCurrency(totalItemWasteCost + costLost);

    await Wastage.create([{
      tenantId,
      inventoryId: snap.inventoryId,
      menuItemId: orderItem.item || undefined,
      orderId,
      orderNumber,
      batchId: snap.batchId || undefined,
      sourceTag: 'cancelled_order',
      quantity: qty,
      unit: inv?.baseUnit || 'pcs',
      costLost,
      reason: reason || `Order #${orderNumber || ''} (${orderItem.name}) cancelled after preparation`,
      loggedBy: actorName,
      loggedById: actorId
    }], session ? { session } : undefined);

    await StockMovement.create([{
      tenantId,
      inventoryId: snap.inventoryId,
      batchId: snap.batchId || null,
      movementType: 'WASTAGE_SPOILED',
      quantityDelta: 0, // Already deducted on KOT/Accept; audit entry records conversion to Wastage
      balanceAfter: Number(inv?.currentStock) || 0,
      costImpact: -costLost,
      referenceType: 'Order',
      referenceId: orderId,
      orderNumber,
      notes: `Cancelled after prep (${orderItem.name}): logged to Wastage`,
      performedBy: actorName,
      performedById: actorId
    }], session ? { session } : undefined);
  }

  orderItem.itemCancelDisposition = 'wasted';
  return { restoredCount: 0, wastedCost: totalItemWasteCost };
}

/**
 * Cancels an order with Condition A (Pending -> 0 deduction) or Condition B (Item-by-Item Restore vs Wastage).
 * Also marks paid orders as refunded and reverses customer loyalty metrics safely.
 */
async function cancelOrderWithDisposition(orderDoc, {
  itemDispositions = [],
  reason = '',
  actorName = 'Staff',
  actorId = null
}) {
  if (!orderDoc) throw new Error('Order not found');
  if (orderDoc.status === 'cancelled') {
    return { order: orderDoc, restoredItemsCount: 0, wastedCost: 0, alreadyCancelled: true };
  }

  const tenantId = orderDoc.tenantId;
  const dispMap = new Map();
  for (const d of itemDispositions || []) {
    if (d && d.orderItemId) {
      dispMap.set(String(d.orderItemId), String(d.action || 'WASTAGE').toUpperCase());
    }
  }

  const summary = await withOptionalTransaction(async (session) => {
    let restoredItemsCount = 0;
    let wastedCost = 0;

    for (const item of orderDoc.items || []) {
      const itemIdStr = String(item._id);
      const requestedAction = dispMap.get(itemIdStr);
      // Safe default: if order is cancelled after prep without explicit item map, default to WASTAGE
      // (unless item was never deducted, where disposition is 'none').
      const action = requestedAction === 'RESTORE' ? 'RESTORE' : 'WASTAGE';

      const res = await applyDispositionToOrderItem({
        tenantId,
        orderId: orderDoc._id,
        orderNumber: orderDoc.orderNumber,
        orderItem: item,
        action,
        reason,
        actorName,
        actorId,
        session
      });
      restoredItemsCount += res.restoredCount;
      wastedCost = roundCurrency(wastedCost + res.wastedCost);
    }

    orderDoc.status = 'cancelled';
    if (orderDoc.paymentStatus === 'paid' || orderDoc.paymentStatus === 'partial') {
      orderDoc.paymentStatus = 'refunded';
    }
    orderDoc.cancellationAudit = {
      cancelledBy: actorName,
      cancelledById: actorId,
      cancelledAt: new Date(),
      reason: reason || 'Cancelled by staff',
      restoredItemsCount,
      wastedCost
    };

    await orderDoc.save(session ? { session } : undefined);
    return { restoredItemsCount, wastedCost };
  });

  // Reverse customer loyalty metrics safely if phone exists
  if (orderDoc.customerDetails?.phone) {
    try {
      const cleanPhone = String(orderDoc.customerDetails.phone).replace(/[^0-9]/g, '');
      const orderAmount = Number(orderDoc.settledAmount || orderDoc.total || 0);
      const pts = orderDoc.loyaltyPointsEarned || Math.round((orderDoc.subTotal || 0) * 0.05);
      const targetCust = await Customer.findOne({ tenantId, phone: cleanPhone });
      if (targetCust) {
        targetCust.totalSpent = Math.max(0, (targetCust.totalSpent || 0) - orderAmount);
        targetCust.visitCount = Math.max(0, (targetCust.visitCount || 0) - 1);
        targetCust.loyaltyPoints = Math.max(0, (targetCust.loyaltyPoints || 0) - pts);
        await targetCust.save();
      }
    } catch (crmErr) {
      console.error('Error adjusting customer on cancellation:', crmErr.message);
    }
  }

  await syncAndBroadcastAvailability(tenantId);

  return {
    order: orderDoc,
    restoredItemsCount: summary.restoredItemsCount,
    wastedCost: summary.wastedCost,
    alreadyCancelled: false
  };
}

/**
 * Records a vendor purchase inward bill, updates Inventory stock & weighted avg cost,
 * creates FIFO batches with custom expiry, detects >10% price spikes, and updates Supplier Khata.
 */
async function recordPurchaseInward({
  tenantId,
  supplierId,
  billNumber = '',
  invoiceDate = new Date(),
  billImageUrl = '',
  ocrConfidence = null,
  entrySource = 'manual',
  items = [],
  paymentMode = 'Cash',
  paidAmount = 0,
  notes = '',
  actorName = 'Admin',
  actorId = null
}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('At least one inward item is required');
  }

  const result = await withOptionalTransaction(async (session) => {
    const supplierQ = Supplier.findOne({ _id: supplierId, tenantId });
    if (session) supplierQ.session(session);
    const supplier = await supplierQ;
    if (!supplier) throw new Error('Supplier not found');

    const processedItems = [];
    let billTotal = 0;
    let hasPriceSpike = false;

    for (const line of items) {
      const invQ = Inventory.findOne({ _id: line.inventoryId, tenantId });
      if (session) invQ.session(session);
      const inv = await invQ;
      if (!inv) throw new Error(`Inventory item not found: ${line.inventoryId}`);

      const purchaseQty = Number(line.purchaseQty) || 0;
      if (purchaseQty <= 0) throw new Error(`Invalid quantity for ${inv.itemName}`);

      const pUnit = normalizeUnit(line.purchaseUnit || inv.purchaseUnit, inv.purchaseUnit);
      const factor = resolveConversionFactor(pUnit, line.conversionFactor || inv.conversionFactor);
      const baseQtyAdded = toBaseUnit(purchaseQty, factor);

      const ratePerPurchaseUnit = Number(line.ratePerPurchaseUnit) || 0;
      const lineTotal = line.lineTotal !== undefined
        ? roundCurrency(line.lineTotal)
        : roundCurrency(purchaseQty * ratePerPurchaseUnit);
      billTotal = roundCurrency(billTotal + lineTotal);

      const newCostPerBaseUnit = baseQtyAdded > 0 ? lineTotal / baseQtyAdded : 0;

      // Price spike detection (>10% jump over lastPurchaseCostPerBaseUnit)
      let priceSpikeDetected = false;
      let priceSpikePercent = 0;
      const prevRate = Number(inv.lastPurchaseCostPerBaseUnit) || Number(inv.avgCostPerBaseUnit) || 0;
      if (prevRate > 0 && newCostPerBaseUnit > prevRate * 1.1) {
        priceSpikeDetected = true;
        priceSpikePercent = Math.round(((newCostPerBaseUnit - prevRate) / prevRate) * 100);
        hasPriceSpike = true;
      }

      // Weighted average cost calculation
      const existingQty = Math.max(0, Number(inv.currentStock) || 0);
      const existingValue = existingQty * (Number(inv.avgCostPerBaseUnit) || 0);
      const combinedQty = existingQty + baseQtyAdded;
      const newAvgCost = combinedQty > 0
        ? Math.round(((existingValue + lineTotal) / combinedQty) * 100000) / 100000
        : newCostPerBaseUnit;

      // Custom expiry date (explicit date or shelfLifeHours)
      let expiresAt = null;
      if (line.expiresAt) {
        const parsed = new Date(line.expiresAt);
        if (!isNaN(parsed.getTime())) expiresAt = parsed;
      } else if (Number(line.shelfLifeHours) > 0) {
        expiresAt = addHoursToDate(new Date(), Number(line.shelfLifeHours));
      } else if (Number(inv.defaultShelfLifeHours) > 0) {
        expiresAt = addHoursToDate(new Date(), Number(inv.defaultShelfLifeHours));
      }

      // Create FIFO Batch
      const [batch] = await InventoryBatch.create([{
        tenantId,
        inventoryId: inv._id,
        batchCode: generateBatchCode('INW'),
        source: 'inward',
        initialQty: baseQtyAdded,
        remainingQty: baseQtyAdded,
        costPerBaseUnit: newCostPerBaseUnit,
        producedAt: new Date(invoiceDate || Date.now()),
        expiresAt,
        status: 'active',
        notes: billNumber ? `Bill #${billNumber}` : 'Purchase Inward',
        createdBy: actorName
      }], session ? { session } : undefined);

      inv.currentStock = Math.round(combinedQty * 10000) / 10000;
      inv.avgCostPerBaseUnit = newAvgCost;
      if (newCostPerBaseUnit > 0) inv.lastPurchaseCostPerBaseUnit = newCostPerBaseUnit;
      inv.isOutOfStock = inv.currentStock <= 0;
      inv.lastRestockedAt = new Date();
      if (!inv.defaultSupplierId) inv.defaultSupplierId = supplier._id;
      await inv.save(session ? { session } : undefined);

      await StockMovement.create([{
        tenantId,
        inventoryId: inv._id,
        batchId: batch._id,
        movementType: 'INWARD',
        quantityDelta: baseQtyAdded,
        balanceAfter: inv.currentStock,
        costImpact: lineTotal,
        referenceType: 'PurchaseInvoice',
        notes: `Inward from ${supplier.name}${billNumber ? ` (#${billNumber})` : ''}`,
        performedBy: actorName,
        performedById: actorId
      }], session ? { session } : undefined);

      processedItems.push({
        inventoryId: inv._id,
        itemName: inv.itemName,
        purchaseQty,
        purchaseUnit: pUnit,
        baseQtyAdded,
        ratePerPurchaseUnit,
        lineTotal,
        expiresAt,
        priceSpikeDetected,
        priceSpikePercent
      });
    }

    // Payment & Supplier Khata balance update
    let effectivePaid = Number(paidAmount) || 0;
    if (paymentMode === 'Cash' || paymentMode === 'UPI' || paymentMode === 'Bank_Transfer') {
      if (paidAmount === undefined || paidAmount === null) effectivePaid = billTotal;
    } else if (paymentMode === 'Khata') {
      effectivePaid = 0;
    }

    const khataDelta = roundCurrency(billTotal - effectivePaid); // (+) owes more, (-) advance paid

    const [invoice] = await PurchaseInvoice.create([{
      tenantId,
      supplierId: supplier._id,
      billNumber,
      invoiceDate: new Date(invoiceDate || Date.now()),
      billImageUrl,
      ocrConfidence,
      entrySource,
      items: processedItems,
      totalAmount: billTotal,
      paymentMode,
      paidAmount: effectivePaid,
      khataAmount: khataDelta,
      hasPriceSpike,
      notes,
      recordedBy: actorName,
      recordedById: actorId
    }], session ? { session } : undefined);

    // Link batch referenceId to invoice
    const invIds = processedItems.map(p => p.inventoryId);
    await InventoryBatch.updateMany(
      { tenantId, inventoryId: { $in: invIds }, purchaseInvoiceId: { $exists: false } },
      { $set: { purchaseInvoiceId: invoice._id } },
      session ? { session } : undefined
    ).catch(() => {});

    supplier.totalPurchases = roundCurrency((supplier.totalPurchases || 0) + billTotal);
    supplier.totalPaid = roundCurrency((supplier.totalPaid || 0) + effectivePaid);
    supplier.currentBalance = roundCurrency((supplier.currentBalance || 0) + khataDelta);
    supplier.lastBillDate = new Date(invoiceDate || Date.now());
    if (effectivePaid > 0) {
      supplier.settlementHistory.push({
        amount: effectivePaid,
        paymentMode: ['Cash', 'UPI', 'Bank_Transfer', 'Cheque'].includes(paymentMode) ? paymentMode : 'UPI',
        paidAt: new Date(),
        referenceNo: billNumber || '',
        notes: `Paid at Purchase Inward${billNumber ? ` (#${billNumber})` : ''}`,
        recordedBy: actorName
      });
    }
    await supplier.save(session ? { session } : undefined);

    return { invoice, supplier, hasPriceSpike };
  });

  await syncAndBroadcastAvailability(tenantId);
  return result;
}

/**
 * Produces a Pre-Batch (Sub-Recipe): deducts raw materials FIFO and credits
 * semi-finished Inventory & InventoryBatch with custom expiry.
 */
async function produceSubRecipeBatch({
  tenantId,
  subRecipeId,
  multiplier = 1,
  customShelfLifeHours = null,
  actorName = 'Chef',
  actorId = null
}) {
  const mult = Number(multiplier) || 1;
  if (mult <= 0) throw new Error('Batch multiplier must be greater than 0');

  const result = await withOptionalTransaction(async (session) => {
    const srQ = SubRecipe.findOne({ _id: subRecipeId, tenantId });
    if (session) srQ.session(session);
    const subRecipe = await srQ;
    if (!subRecipe) throw new Error('Sub-recipe not found');

    const semiQ = Inventory.findOne({ _id: subRecipe.inventoryItemId, tenantId });
    if (session) semiQ.session(session);
    const semiInv = await semiQ;
    if (!semiInv) throw new Error('Linked semi-finished inventory item not found');

    let totalRawCost = 0;

    for (const raw of subRecipe.rawIngredients || []) {
      const rawQty = Math.round((Number(raw.quantityInBaseUnit) || 0) * mult * 10000) / 10000;
      const cut = await deductFromInventoryFIFO({
        tenantId,
        inventoryId: raw.inventoryId,
        qtyNeeded: rawQty,
        movementType: 'BATCH_PRODUCE_RAW_OUT',
        referenceType: 'SubRecipe',
        referenceId: subRecipe._id,
        notes: `Produced ${mult}x ${subRecipe.name}`,
        performedBy: actorName,
        performedById: actorId,
        strictPositive: true,
        session
      });
      totalRawCost = roundCurrency(totalRawCost + cut.totalCost);
    }

    const yieldAdded = Math.round((Number(subRecipe.yieldQuantity) || 0) * mult * 10000) / 10000;
    const costPerUnit = yieldAdded > 0 ? totalRawCost / yieldAdded : 0;
    const shelfHours = Number(customShelfLifeHours) > 0
      ? Number(customShelfLifeHours)
      : (Number(subRecipe.shelfLifeHours) || 24);
    const expiresAt = addHoursToDate(new Date(), shelfHours);

    const [batch] = await InventoryBatch.create([{
      tenantId,
      inventoryId: semiInv._id,
      batchCode: generateBatchCode('PREP'),
      source: 'sub_recipe',
      subRecipeId: subRecipe._id,
      initialQty: yieldAdded,
      remainingQty: yieldAdded,
      costPerBaseUnit: costPerUnit,
      producedAt: new Date(),
      expiresAt,
      status: 'active',
      notes: `${subRecipe.name} (${mult}x batch)`,
      createdBy: actorName
    }], session ? { session } : undefined);

    // Re-fetch semiInv after raw deductions in case any raw ingredient shares the same inventoryId
    const freshSemiQ = Inventory.findOne({ _id: subRecipe.inventoryItemId, tenantId });
    if (session) freshSemiQ.session(session);
    const freshSemiInv = await freshSemiQ;
    if (!freshSemiInv) throw new Error('Linked semi-finished inventory item not found');

    const prevQty = Math.max(0, Number(freshSemiInv.currentStock) || 0);
    const prevVal = prevQty * (Number(freshSemiInv.avgCostPerBaseUnit) || 0);
    const newQty = Math.round((prevQty + yieldAdded) * 10000) / 10000;

    freshSemiInv.currentStock = newQty;
    freshSemiInv.avgCostPerBaseUnit = newQty > 0 ? Math.round(((prevVal + totalRawCost) / newQty) * 100000) / 100000 : costPerUnit;
    freshSemiInv.isSemiFinished = true;
    freshSemiInv.isOutOfStock = newQty <= 0;
    freshSemiInv.lastRestockedAt = new Date();
    await freshSemiInv.save(session ? { session } : undefined);

    await StockMovement.create([{
      tenantId,
      inventoryId: semiInv._id,
      batchId: batch._id,
      movementType: 'BATCH_PRODUCE_SEMI_IN',
      quantityDelta: yieldAdded,
      balanceAfter: newQty,
      costImpact: totalRawCost,
      referenceType: 'SubRecipe',
      referenceId: subRecipe._id,
      notes: `Batch ${batch.batchCode} produced (+${yieldAdded} ${semiInv.baseUnit}, expires in ${shelfHours}h)`,
      performedBy: actorName,
      performedById: actorId
    }], session ? { session } : undefined);

    return { batch, semiInv, totalRawCost, yieldAdded };
  });

  await syncAndBroadcastAvailability(tenantId);
  return result;
}

/**
 * Day-End Leftover Reconcile for semi-finished or perishable batches:
 * Supports WASTAGE (writes off remaining batch qty) or CARRY_FORWARD (extends expiry into tomorrow).
 */
async function reconcileDayEndBatch({
  tenantId,
  batchId,
  inventoryId,
  action, // 'WASTAGE' | 'CARRY_FORWARD'
  quantity = null, // Optional partial quantity; defaults to full remainingQty
  extendHours = 24,
  reason = 'Day-end leftover reconciliation',
  actorName = 'Chef',
  actorId = null
}) {
  const act = String(action || '').toUpperCase();
  if (!['WASTAGE', 'CARRY_FORWARD'].includes(act)) {
    throw new Error('Action must be WASTAGE or CARRY_FORWARD');
  }

  const result = await withOptionalTransaction(async (session) => {
    let batch = null;
    if (batchId) {
      const bQ = InventoryBatch.findOne({ _id: batchId, tenantId });
      if (session) bQ.session(session);
      batch = await bQ;
    }

    const invQ = Inventory.findOne({ _id: batch ? batch.inventoryId : inventoryId, tenantId });
    if (session) invQ.session(session);
    const inv = await invQ;
    if (!inv) throw new Error('Inventory item not found');

    const targetQty = quantity !== null && quantity !== undefined
      ? Math.max(0, Number(quantity))
      : (batch ? Number(batch.remainingQty) : Number(inv.currentStock));

    if (act === 'WASTAGE') {
      if (targetQty <= 0) return { inv, batch, costLost: 0, wastedQty: 0 };

      const unitCost = Number(batch?.costPerBaseUnit) || Number(inv.avgCostPerBaseUnit) || 0;
      const costLost = roundCurrency(targetQty * unitCost);

      if (batch) {
        batch.remainingQty = Math.max(0, Math.round((batch.remainingQty - targetQty) * 10000) / 10000);
        if (batch.remainingQty <= 0) batch.status = 'reconciled';
        await batch.save(session ? { session } : undefined);
      }

      inv.currentStock = Math.max(0, Math.round((inv.currentStock - targetQty) * 10000) / 10000);
      inv.isOutOfStock = inv.currentStock <= 0;
      await inv.save(session ? { session } : undefined);

      await Wastage.create([{
        tenantId,
        inventoryId: inv._id,
        batchId: batch?._id || undefined,
        sourceTag: 'prep_leftover',
        quantity: targetQty,
        unit: inv.baseUnit,
        costLost,
        reason,
        loggedBy: actorName,
        loggedById: actorId
      }], session ? { session } : undefined);

      await StockMovement.create([{
        tenantId,
        inventoryId: inv._id,
        batchId: batch?._id || null,
        movementType: 'DAY_END_LEFTOVER_WASTE',
        quantityDelta: -targetQty,
        balanceAfter: inv.currentStock,
        costImpact: -costLost,
        referenceType: 'Wastage',
        notes: reason,
        performedBy: actorName,
        performedById: actorId
      }], session ? { session } : undefined);

      return { inv, batch, costLost, wastedQty: targetQty };
    }

    // CARRY_FORWARD
    if (batch) {
      batch.expiresAt = addHoursToDate(new Date(), Number(extendHours) || 24);
      batch.source = 'carry_forward';
      await batch.save(session ? { session } : undefined);
    }

    await StockMovement.create([{
      tenantId,
      inventoryId: inv._id,
      batchId: batch?._id || null,
      movementType: 'DAY_END_CARRY_FORWARD',
      quantityDelta: 0,
      balanceAfter: inv.currentStock,
      costImpact: 0,
      referenceType: 'Manual',
      notes: `Carried forward ${targetQty} ${inv.baseUnit} (+${extendHours}h)`,
      performedBy: actorName,
      performedById: actorId
    }], session ? { session } : undefined);

    return { inv, batch, costLost: 0, carriedQty: targetQty };
  });

  await syncAndBroadcastAvailability(tenantId);
  return result;
}

/**
 * Processes a Blind Physical Stock Audit submission, computing variance and financial loss,
 * updating shelf stock, and logging immutable audit records.
 */
async function submitBlindAudit({
  tenantId,
  counts = [], // [{ inventoryId, actualCountedQty }]
  notes = '',
  actorName = 'Staff',
  actorId = null
}) {
  if (!Array.isArray(counts) || counts.length === 0) {
    throw new Error('At least one counted item is required');
  }

  const auditDoc = await withOptionalTransaction(async (session) => {
    const logItems = [];
    let totalShortageLoss = 0;
    let totalSurplusValue = 0;

    for (const row of counts) {
      const invQ = Inventory.findOne({ _id: row.inventoryId, tenantId });
      if (session) invQ.session(session);
      const inv = await invQ;
      if (!inv) continue;

      const actual = Math.max(0, Number(row.actualCountedQty) || 0);
      const expected = Math.max(0, Number(inv.currentStock) || 0);
      const variance = Math.round((actual - expected) * 10000) / 10000;
      const unitCost = Number(inv.avgCostPerBaseUnit) || 0;
      const varianceValue = roundCurrency(variance * unitCost);

      if (variance < 0) {
        totalShortageLoss = roundCurrency(totalShortageLoss + Math.abs(varianceValue));
      } else if (variance > 0) {
        totalSurplusValue = roundCurrency(totalSurplusValue + varianceValue);
      }

      if (Math.abs(variance) > 0.0001) {
        inv.currentStock = actual;
        inv.isOutOfStock = actual <= 0;
        await inv.save(session ? { session } : undefined);

        // Sync batches roughly when shortage/surplus detected
        if (variance < 0) {
          let toShrink = Math.abs(variance);
          const bQ = InventoryBatch.find({ tenantId, inventoryId: inv._id, status: 'active', remainingQty: { $gt: 0 } })
            .sort({ expiresAt: 1, producedAt: 1 });
          if (session) bQ.session(session);
          const batches = await bQ;
          for (const b of batches) {
            if (toShrink <= 0) break;
            const cut = Math.min(b.remainingQty, toShrink);
            b.remainingQty = Math.round((b.remainingQty - cut) * 10000) / 10000;
            if (b.remainingQty <= 0) b.status = 'exhausted';
            await b.save(session ? { session } : undefined);
            toShrink -= cut;
          }
        }

        await StockMovement.create([{
          tenantId,
          inventoryId: inv._id,
          movementType: 'MANUAL_AUDIT_ADJUST',
          quantityDelta: variance,
          balanceAfter: actual,
          costImpact: varianceValue,
          referenceType: 'BlindAudit',
          notes: `Blind audit count (${expected} -> ${actual} ${inv.baseUnit})${notes ? `: ${notes}` : ''}`,
          performedBy: actorName,
          performedById: actorId
        }], session ? { session } : undefined);
      }

      logItems.push({
        inventoryId: inv._id,
        itemName: inv.itemName,
        baseUnit: inv.baseUnit,
        systemExpectedQty: expected,
        actualCountedQty: actual,
        varianceQty: variance,
        avgCostPerBaseUnit: unitCost,
        varianceValue
      });
    }

    const [created] = await BlindAuditLog.create([{
      tenantId,
      submittedBy: actorId,
      submittedByName: actorName,
      items: logItems,
      totalShortageLoss,
      totalSurplusValue,
      notes
    }], session ? { session } : undefined);

    return created;
  });

  await syncAndBroadcastAvailability(tenantId);
  return auditDoc;
}

module.exports = {
  deductFromInventoryFIFO,
  deductOrderInventoryIfNeeded,
  applyDispositionToOrderItem,
  cancelOrderWithDisposition,
  recordPurchaseInward,
  produceSubRecipeBatch,
  reconcileDayEndBatch,
  submitBlindAudit
};
