const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const auth = require('../middleware/auth');
const checkRole = require('../middleware/checkRole');
const Wastage = require('../models/Wastage');
const Inventory = require('../models/Inventory');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const { roundCurrency } = require('../utils/unitConverter');
const { deductFromInventoryFIFO } = require('../utils/inventoryEngine');
const { syncAndBroadcastAvailability } = require('../utils/availabilityEngine');

function resolveTenantId(req) {
  return req.tenantId || req.user?.tenantId?._id || req.user?.tenantId || req.query?.tenantId || req.body?.tenantId;
}

function getDateWindow(period = 'this_week', startDate = null, endDate = null) {
  const now = new Date();
  let start = new Date(now);
  let end = new Date(now);
  end.setHours(23, 59, 59, 999);

  if (period === 'today') {
    start.setHours(0, 0, 0, 0);
  } else if (period === 'yesterday') {
    start.setDate(now.getDate() - 1);
    start.setHours(0, 0, 0, 0);
    end = new Date(start);
    end.setHours(23, 59, 59, 999);
  } else if (period === 'this_month') {
    start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  } else if (period === 'custom' && startDate && endDate) {
    start = new Date(`${startDate}T00:00:00.000`);
    end = new Date(`${endDate}T23:59:59.999`);
  } else {
    // default this_week (last 7 days)
    start.setDate(now.getDate() - 6);
    start.setHours(0, 0, 0, 0);
  }
  return { start, end };
}

/**
 * GET /api/wastage
 * Returns Wastage & Food Loss Hub metrics, Top 3 Drivers, AI Wastage Radar insights, and audit records.
 */
router.get('/', auth, checkRole(['admin', 'manager']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const { period = 'this_week', startDate, endDate, sourceTag = 'all', category = 'all', search = '' } = req.query;
    const { start, end } = getDateWindow(period, startDate, endDate);

    const [records, invoices] = await Promise.all([
      Wastage.find({
        tenantId,
        createdAt: { $gte: start, $lte: end }
      })
        .populate('inventoryId', 'itemName category baseUnit isSemiFinished')
        .populate('menuItemId', 'name')
        .sort({ createdAt: -1 })
        .lean(),
      PurchaseInvoice.find({
        tenantId,
        invoiceDate: { $gte: start, $lte: end }
      }).select('totalAmount').lean()
    ]);

    const totalPurchases = roundCurrency(invoices.reduce((s, inv) => s + (Number(inv.totalAmount) || 0), 0));
    let totalWastageLoss = 0;
    const bySource = {
      cancelled_order: { cost: 0, count: 0 },
      prep_leftover: { cost: 0, count: 0 },
      kitchen_accident: { cost: 0, count: 0 },
      shelf_expiry: { cost: 0, count: 0 }
    };
    const byIngredient = new Map();
    const staffAccidents = new Map();

    for (const r of records) {
      const cost = Number(r.costLost) || 0;
      totalWastageLoss = roundCurrency(totalWastageLoss + cost);
      if (bySource[r.sourceTag]) {
        bySource[r.sourceTag].cost = roundCurrency(bySource[r.sourceTag].cost + cost);
        bySource[r.sourceTag].count += 1;
      }

      const invKey = String(r.inventoryId?._id || r.inventoryId || 'unknown');
      const existing = byIngredient.get(invKey) || {
        inventoryId: invKey,
        itemName: r.inventoryId?.itemName || 'Unknown Item',
        isSemiFinished: Boolean(r.inventoryId?.isSemiFinished),
        category: r.inventoryId?.category || 'Other',
        totalCost: 0,
        incidents: 0
      };
      existing.totalCost = roundCurrency(existing.totalCost + cost);
      existing.incidents += 1;
      byIngredient.set(invKey, existing);

      if (r.sourceTag === 'kitchen_accident' && r.loggedBy) {
        const sKey = r.loggedBy;
        const prevStaff = staffAccidents.get(sKey) || { staff: sKey, cost: 0, count: 0 };
        prevStaff.cost = roundCurrency(prevStaff.cost + cost);
        prevStaff.count += 1;
        staffAccidents.set(sKey, prevStaff);
      }
    }

    const wastagePct = totalPurchases > 0
      ? Math.round((totalWastageLoss / totalPurchases) * 10000) / 100
      : 0;

    const topDrivers = Array.from(byIngredient.values())
      .sort((a, b) => b.totalCost - a.totalCost)
      .slice(0, 3)
      .map(d => ({
        ...d,
        sharePct: totalWastageLoss > 0 ? Math.round((d.totalCost / totalWastageLoss) * 1000) / 10 : 0
      }));

    // Build actionable AI Wastage Radar recommendations from actual data
    const radarRecommendations = [];
    const topLeftoverDriver = Array.from(byIngredient.values())
      .filter(d => d.isSemiFinished)
      .sort((a, b) => b.totalCost - a.totalCost)[0];
    if (topLeftoverDriver && topLeftoverDriver.totalCost > 0) {
      radarRecommendations.push({
        title: `Scale down morning pre-batch of ${topLeftoverDriver.itemName}`,
        detail: `${topLeftoverDriver.itemName} drove ₹${Math.round(topLeftoverDriver.totalCost)} in waste across ${topLeftoverDriver.incidents} incident(s). Reducing early-week batch size by ~20% helps prevent closing write-offs.`,
        estimatedWeeklySavings: Math.round(topLeftoverDriver.totalCost * 0.65)
      });
    }
    const topStaffError = Array.from(staffAccidents.values()).sort((a, b) => b.cost - a.cost)[0];
    if (topStaffError && topStaffError.count >= 2) {
      radarRecommendations.push({
        title: `Prep calibration needed for ${topStaffError.staff}`,
        detail: `${topStaffError.count} kitchen accident/spoilage entries (₹${Math.round(topStaffError.cost)}) logged in this window.`,
        estimatedWeeklySavings: Math.round(topStaffError.cost * 0.5)
      });
    }

    // Filter table records
    const filteredRecords = records.filter(r => {
      if (sourceTag !== 'all' && r.sourceTag !== sourceTag) return false;
      if (category !== 'all' && r.inventoryId?.category !== category) return false;
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        const hay = `${r.inventoryId?.itemName || ''} ${r.orderNumber || ''} ${r.loggedBy || ''} ${r.reason || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    res.json({
      success: true,
      period: { start, end },
      kpis: {
        totalWastageLoss,
        totalIncidents: records.length,
        totalPurchases,
        wastagePct,
        targetPct: 2.0,
        bySource
      },
      topDrivers,
      radarRecommendations,
      records: filteredRecords
    });
  } catch (err) {
    console.error('GET /api/wastage error:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/wastage
 * Records a manual wastage incident (kitchen_accident, shelf_expiry, prep_leftover)
 * and deducts stock FIFO.
 */
router.post('/', auth, checkRole(['admin', 'manager', 'chef', 'kitchen', 'staff']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const { inventoryId, quantity, sourceTag = 'kitchen_accident', reason } = req.body;
    if (!mongoose.Types.ObjectId.isValid(inventoryId)) {
      return res.status(400).json({ error: 'Valid inventoryId is required' });
    }
    const qty = Number(quantity);
    if (!qty || qty <= 0) return res.status(400).json({ error: 'Positive quantity is required' });
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: 'Operational reason is required' });
    }

    const inv = await Inventory.findOne({ _id: inventoryId, tenantId });
    if (!inv) return res.status(404).json({ error: 'Inventory item not found' });

    const actorName = req.user?.name || req.user?.role || 'Staff';
    const cut = await deductFromInventoryFIFO({
      tenantId,
      inventoryId: inv._id,
      qtyNeeded: qty,
      movementType: sourceTag === 'shelf_expiry' ? 'SHELF_EXPIRY_WASTE' : 'WASTAGE_SPOILED',
      referenceType: 'Wastage',
      notes: String(reason).trim(),
      performedBy: actorName,
      performedById: req.user?.id || null
    });

    const record = await Wastage.create({
      tenantId,
      inventoryId: inv._id,
      sourceTag,
      quantity: qty,
      unit: inv.baseUnit,
      costLost: cut.totalCost || roundCurrency(qty * (Number(inv.avgCostPerBaseUnit) || 0)),
      reason: String(reason).trim(),
      loggedBy: actorName,
      loggedById: req.user?.id || null
    });

    await syncAndBroadcastAvailability(tenantId);
    res.status(201).json({ success: true, record });
  } catch (err) {
    console.error('POST /api/wastage error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
