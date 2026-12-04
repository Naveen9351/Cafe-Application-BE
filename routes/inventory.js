const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const cloudinary = require('cloudinary').v2;
const Tesseract = require('tesseract.js');

const auth = require('../middleware/auth');
const checkRole = require('../middleware/checkRole');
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
const Order = require('../models/Order');
const KhataRecord = require('../models/KhataRecord');
const { formatDualUnit, normalizeUnit, roundCurrency } = require('../utils/unitConverter');
const {
  deductFromInventoryFIFO,
  recordPurchaseInward,
  produceSubRecipeBatch,
  reconcileDayEndBatch,
  submitBlindAudit
} = require('../utils/inventoryEngine');
const {
  computeTenantMenuAvailability,
  syncAndBroadcastAvailability,
  findMatchingRecipe,
  calculateRecipeMaxPortions
} = require('../utils/availabilityEngine');

// Multer setup for Vendor Bill / Parchi image uploads
const billStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, '../uploads/bills');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, `bill-${Date.now()}-${Math.round(Math.random() * 1e6)}${path.extname(file.originalname || '.jpg')}`);
  }
});

const uploadBill = multer({
  storage: billStorage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/') || file.mimetype === 'application/pdf') {
      cb(null, true);
    } else {
      cb(new Error('Only image or PDF bill files are allowed'), false);
    }
  }
});

function resolveTenantId(req) {
  return req.tenantId || req.user?.tenantId?._id || req.user?.tenantId || req.query?.tenantId || req.body?.tenantId;
}

function isSupervisorRole(role) {
  return ['super_admin', 'admin', 'manager'].includes(String(role || '').toLowerCase());
}

async function uploadBillProof(filePath, tenantId) {
  if (cloudinary.config().cloud_name && cloudinary.config().api_key) {
    try {
      const folder = tenantId ? `cafe/${tenantId}/bills` : 'cafe/general/bills';
      const res = await cloudinary.uploader.upload(filePath, { folder });
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      return res.secure_url;
    } catch (e) {
      console.warn('Cloudinary bill upload fallback to local:', e.message);
    }
  }
  return `/uploads/bills/${path.basename(filePath)}`;
}

// =============================================================================
// 1. PUBLIC QR & POS AVAILABILITY + CART SOFT-LOCK RESERVATIONS
// =============================================================================

/**
 * GET /api/inventory/availability?tenantId=...&sessionId=...
 * Public endpoint for QR Menu & POS to know which tracked dishes are Sold Out.
 */
router.get('/availability', async (req, res) => {
  try {
    const tenantId = req.query.tenantId || req.tenantId || req.user?.tenantId;
    if (!tenantId || !mongoose.Types.ObjectId.isValid(tenantId)) {
      return res.status(400).json({ error: 'Valid tenantId is required' });
    }
    const avail = await computeTenantMenuAvailability(tenantId, {
      excludeSessionId: req.query.sessionId || null
    });
    res.json({ success: true, ...avail });
  } catch (err) {
    console.error('Availability fetch error:', err);
    res.status(500).json({ error: 'Failed to compute stock availability' });
  }
});

/**
 * POST /api/inventory/cart-hold
 * Atomically reserves QR cart items for 10 minutes so two customers never fight over the last unit.
 * Body: { tenantId, sessionId, tableNumber, items: [{ menuItemId, variantName, quantity, addons }] }
 */
router.post('/cart-hold', async (req, res) => {
  try {
    const { tenantId, sessionId, tableNumber = '', items = [] } = req.body;
    if (!tenantId || !mongoose.Types.ObjectId.isValid(tenantId) || !sessionId) {
      return res.status(400).json({ error: 'tenantId and sessionId are required' });
    }

    const cleanSession = String(sessionId).trim();
    const ttlMinutes = 10;
    const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);

    // Compute availability excluding this user's own previous holds
    const { items: availMap } = await computeTenantMenuAvailability(tenantId, {
      excludeSessionId: cleanSession
    });

    // Validate requested cart items against remaining capacity
    const requestedMap = new Map();
    for (const ci of items || []) {
      const mId = String(ci.menuItemId || ci.itemId || ci.id || '').split('_')[0];
      if (!mongoose.Types.ObjectId.isValid(mId)) continue;
      const vName = String(ci.variantName || ci.variant?.name || 'Default').trim() || 'Default';
      const key = `${mId}::${vName}`;
      const existing = requestedMap.get(key) || {
        menuItemId: mId,
        variantName: vName,
        addons: ci.addons || [],
        quantity: 0
      };
      existing.quantity += Math.max(1, Number(ci.quantity) || 1);
      requestedMap.set(key, existing);
    }

    for (const reqItem of requestedMap.values()) {
      const dishAvail = availMap[reqItem.menuItemId];
      if (!dishAvail || !dishAvail.trackingEnabled || !dishAvail.auto86Enabled) continue;
      const varAvail = dishAvail.variants?.[reqItem.variantName] || dishAvail;
      if (varAvail.maxPortions !== null && varAvail.maxPortions !== undefined && reqItem.quantity > varAvail.maxPortions) {
        return res.status(409).json({
          success: false,
          code: 'CART_LIMIT_REACHED',
          menuItemId: reqItem.menuItemId,
          variantName: reqItem.variantName,
          maxPortions: varAvail.maxPortions,
          message: varAvail.maxPortions <= 0
            ? 'This item just sold out from another customer cart.'
            : `Only ${varAvail.maxPortions} available right now.`
        });
      }
    }

    // Replace holds for this session atomically
    await CartReservation.deleteMany({ tenantId, sessionId: cleanSession });
    if (requestedMap.size > 0) {
      const docs = Array.from(requestedMap.values()).map(r => ({
        tenantId,
        sessionId: cleanSession,
        tableNumber,
        menuItemId: r.menuItemId,
        variantName: r.variantName,
        addons: r.addons,
        quantity: r.quantity,
        expiresAt
      }));
      await CartReservation.insertMany(docs);
    }

    const updatedAvail = await syncAndBroadcastAvailability(tenantId);
    res.json({ success: true, expiresAt, availability: updatedAvail?.items || {} });
  } catch (err) {
    console.error('Cart hold error:', err);
    res.status(500).json({ error: 'Failed to update cart reservation' });
  }
});

/**
 * DELETE /api/inventory/cart-hold?tenantId=...&sessionId=...
 * Releases QR cart holds immediately when a customer clears or discards cart.
 */
router.delete('/cart-hold', async (req, res) => {
  try {
    const tenantId = req.query.tenantId || req.body?.tenantId;
    const sessionId = req.query.sessionId || req.body?.sessionId;
    if (!tenantId || !mongoose.Types.ObjectId.isValid(tenantId) || !sessionId) {
      return res.status(400).json({ error: 'tenantId and sessionId are required' });
    }
    await CartReservation.deleteMany({ tenantId, sessionId: String(sessionId).trim() });
    const updatedAvail = await syncAndBroadcastAvailability(tenantId);
    res.json({ success: true, availability: updatedAvail?.items || {} });
  } catch (err) {
    console.error('Release cart hold error:', err);
    res.status(500).json({ error: 'Failed to release cart hold' });
  }
});

// =============================================================================
// 2. MASTER INVENTORY CRUD & DASHBOARD METRICS
// =============================================================================

/**
 * GET /api/inventory
 * Returns master inventory items with dual-unit formatting, menu link counts, active batches, and KPI summary.
 * Purchase costs & vendor debt are masked for non-supervisor roles (waiter/chef/cashier).
 */
router.get('/', auth, async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    if (!tenantId) return res.status(400).json({ error: 'Tenant context required' });

    const showFinancials = isSupervisorRole(req.user?.role);
    const { category, search, status } = req.query;

    const filter = { tenantId };
    if (category && category !== 'All' && category !== 'all') {
      filter.category = category;
    }
    if (search && search.trim()) {
      filter.itemName = { $regex: search.trim(), $options: 'i' };
    }

    const [items, recipes, activeBatches, suppliers, recentOrders] = await Promise.all([
      Inventory.find(filter).populate('defaultSupplierId', 'name phone').sort({ itemName: 1 }).lean(),
      Recipe.find({ tenantId }).select('menuItemId directInventoryId ingredients.inventoryId ingredients.fallbackIngredients.inventoryId').lean(),
      InventoryBatch.find({ tenantId, status: 'active', remainingQty: { $gt: 0 } }).sort({ expiresAt: 1 }).lean(),
      showFinancials ? Supplier.find({ tenantId }).select('currentBalance').lean() : Promise.resolve([]),
      showFinancials
        ? Order.find({
            tenantId,
            status: { $nin: ['cancelled'] },
            createdAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) }
          }).select('total items.deductionSnapshot').lean()
        : Promise.resolve([])
    ]);

    // Count how many menu items reference each inventory item
    const menuLinkMap = new Map();
    for (const r of recipes) {
      const mId = String(r.menuItemId);
      const addLink = (invId) => {
        if (!invId) return;
        const key = String(invId);
        if (!menuLinkMap.has(key)) menuLinkMap.set(key, new Set());
        menuLinkMap.get(key).add(mId);
      };
      addLink(r.directInventoryId);
      for (const ing of r.ingredients || []) {
        addLink(ing.inventoryId);
        for (const fb of ing.fallbackIngredients || []) addLink(fb.inventoryId);
      }
    }

    // Group active batches per inventory item
    const batchMap = new Map();
    const now = Date.now();
    const expiringSoonAlerts = [];
    for (const b of activeBatches) {
      const k = String(b.inventoryId);
      if (!batchMap.has(k)) batchMap.set(k, []);
      batchMap.get(k).push(b);
      if (b.expiresAt && new Date(b.expiresAt).getTime() - now <= 24 * 60 * 60 * 1000) {
        expiringSoonAlerts.push(b);
      }
    }

    let totalValue = 0;
    let lowStockCount = 0;
    let outOfStockCount = 0;

    const enriched = items.map(item => {
      const cur = Math.max(0, Number(item.currentStock) || 0);
      const thresh = Math.max(0, Number(item.threshold) || 0);
      const isOut = cur <= 0;
      const isLow = !isOut && cur <= thresh;

      if (isOut) outOfStockCount++;
      if (isLow) lowStockCount++;

      const itemValue = roundCurrency(cur * (Number(item.avgCostPerBaseUnit) || 0));
      totalValue = roundCurrency(totalValue + itemValue);

      const dual = formatDualUnit(cur, item.baseUnit, item.purchaseUnit, item.conversionFactor);
      const denom = Number(item.maxCapacity) > 0 ? Number(item.maxCapacity) : Math.max(thresh * 2, cur || 1);
      const progressPct = Math.min(100, Math.round((cur / denom) * 100));

      const itemBatches = batchMap.get(String(item._id)) || [];
      const earliestExpiry = itemBatches.find(b => b.expiresAt)?.expiresAt || null;

      return {
        ...item,
        avgCostPerBaseUnit: showFinancials ? item.avgCostPerBaseUnit : undefined,
        lastPurchaseCostPerBaseUnit: showFinancials ? item.lastPurchaseCostPerBaseUnit : undefined,
        inventoryValue: showFinancials ? itemValue : undefined,
        dualUnit: dual,
        progressPct,
        stockStatus: isOut ? 'out_of_stock' : (isLow ? 'low_stock' : 'healthy'),
        menuLinksCount: menuLinkMap.get(String(item._id))?.size || 0,
        activeBatchesCount: itemBatches.length,
        earliestExpiry
      };
    });

    const filteredByStatus = status === 'low'
      ? enriched.filter(i => i.stockStatus === 'low_stock')
      : (status === 'out'
        ? enriched.filter(i => i.stockStatus === 'out_of_stock')
        : (status === 'attention'
          ? enriched.filter(i => i.stockStatus !== 'healthy')
          : enriched));

    let liveFoodCostPct = 0;
    let vendorKhataDue = 0;
    if (showFinancials) {
      let rev7d = 0;
      let cogs7d = 0;
      for (const ord of recentOrders) {
        rev7d += Number(ord.total) || 0;
        for (const it of ord.items || []) {
          for (const snap of it.deductionSnapshot || []) {
            cogs7d += (Number(snap.quantity) || 0) * (Number(snap.costPerBaseUnit) || 0);
          }
        }
      }
      liveFoodCostPct = rev7d > 0 ? Math.round((cogs7d / rev7d) * 1000) / 10 : 0;
      vendorKhataDue = roundCurrency(
        suppliers.reduce((sum, s) => sum + Math.max(0, Number(s.currentBalance) || 0), 0)
      );
    }

    res.json({
      success: true,
      items: filteredByStatus,
      summary: {
        totalMaterials: items.length,
        lowStockCount,
        outOfStockCount,
        expiringSoonCount: expiringSoonAlerts.length,
        totalInventoryValue: showFinancials ? totalValue : undefined,
        liveFoodCostPct: showFinancials ? liveFoodCostPct : undefined,
        vendorKhataDue: showFinancials ? vendorKhataDue : undefined
      }
    });
  } catch (err) {
    console.error('GET /api/inventory error:', err);
    res.status(500).json({ error: 'Failed to load inventory' });
  }
});

/**
 * POST /api/inventory
 * Create new raw material or semi-finished item.
 */
router.post('/', auth, checkRole(['admin', 'manager']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const {
      itemName,
      category = 'Other',
      baseUnit,
      purchaseUnit = 'Kg',
      conversionFactor = 1000,
      currentStock = 0,
      threshold = 5000,
      maxCapacity = 0,
      avgCostPerBaseUnit = 0,
      isSemiFinished = false,
      defaultShelfLifeHours = 0,
      auto86Enabled = true,
      defaultSupplierId = null
    } = req.body;

    if (!itemName || !baseUnit) {
      return res.status(400).json({ error: 'itemName and baseUnit (ml, g, pcs) are required' });
    }

    const cleanName = String(itemName).trim();
    const existing = await Inventory.findOne({ tenantId, itemName: { $regex: `^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
    if (existing) {
      return res.status(409).json({ error: `Inventory item "${cleanName}" already exists` });
    }

    const stockNum = Math.max(0, Number(currentStock) || 0);
    const pUnit = normalizeUnit(purchaseUnit, baseUnit === 'ml' ? 'Ltr' : (baseUnit === 'g' ? 'Kg' : 'pcs'));

    const item = await Inventory.create({
      tenantId,
      itemName: cleanName,
      category: isSemiFinished ? 'Semi-Finished' : category,
      baseUnit,
      purchaseUnit: pUnit,
      conversionFactor: Number(conversionFactor) > 0 ? Number(conversionFactor) : 1,
      currentStock: stockNum,
      threshold: Math.max(0, Number(threshold) || 0),
      maxCapacity: Math.max(0, Number(maxCapacity) || 0),
      avgCostPerBaseUnit: Math.max(0, Number(avgCostPerBaseUnit) || 0),
      lastPurchaseCostPerBaseUnit: Math.max(0, Number(avgCostPerBaseUnit) || 0),
      isSemiFinished: Boolean(isSemiFinished),
      defaultShelfLifeHours: Math.max(0, Number(defaultShelfLifeHours) || 0),
      auto86Enabled: auto86Enabled !== false,
      isOutOfStock: stockNum <= 0,
      defaultSupplierId: mongoose.Types.ObjectId.isValid(defaultSupplierId) ? defaultSupplierId : undefined
    });

    if (stockNum > 0) {
      await InventoryBatch.create({
        tenantId,
        inventoryId: item._id,
        batchCode: `OPN-${Date.now().toString().slice(-6)}`,
        source: 'manual',
        initialQty: stockNum,
        remainingQty: stockNum,
        costPerBaseUnit: item.avgCostPerBaseUnit,
        expiresAt: item.defaultShelfLifeHours > 0 ? new Date(Date.now() + item.defaultShelfLifeHours * 3600000) : null,
        status: 'active',
        notes: 'Opening stock',
        createdBy: req.user?.name || 'Admin'
      });

      await StockMovement.create({
        tenantId,
        inventoryId: item._id,
        movementType: 'INWARD',
        quantityDelta: stockNum,
        balanceAfter: stockNum,
        costImpact: roundCurrency(stockNum * item.avgCostPerBaseUnit),
        referenceType: 'Manual',
        notes: 'Initial opening stock',
        performedBy: req.user?.name || 'Admin',
        performedById: req.user?.id || null
      });
    }

    await syncAndBroadcastAvailability(tenantId);
    res.status(201).json({ success: true, item });
  } catch (err) {
    console.error('POST /api/inventory error:', err);
    res.status(500).json({ error: err.message || 'Failed to create inventory item' });
  }
});

/**
 * PUT /api/inventory/:id
 * Update metadata, threshold, conversionFactor, or Auto-86 toggle.
 */
router.put('/:id', auth, checkRole(['admin', 'manager']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid Inventory ID' });
    }

    const allowed = [
      'itemName', 'category', 'purchaseUnit', 'conversionFactor', 'threshold',
      'maxCapacity', 'avgCostPerBaseUnit', 'auto86Enabled', 'defaultShelfLifeHours', 'defaultSupplierId', 'isSemiFinished'
    ];
    const updates = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }
    if (updates.defaultSupplierId === '') updates.defaultSupplierId = null;

    const item = await Inventory.findOneAndUpdate(
      { _id: req.params.id, tenantId },
      { $set: updates },
      { new: true }
    );
    if (!item) return res.status(404).json({ error: 'Inventory item not found' });

    await syncAndBroadcastAvailability(tenantId);
    res.json({ success: true, item });
  } catch (err) {
    console.error('PUT /api/inventory/:id error:', err);
    res.status(500).json({ error: err.message || 'Failed to update inventory item' });
  }
});

// =============================================================================
// 3. PURCHASE INWARD & GEMINI VISION VENDOR BILL OCR
// =============================================================================

/**
 * POST /api/inventory/ocr-parse
 * Uploads vendor parchi/invoice photo, runs Gemini Vision (with Tesseract fallback),
 * matches extracted line items against tenant's existing Inventory catalog, and returns preview.
 */
router.post('/ocr-parse', auth, checkRole(['admin', 'manager']), uploadBill.single('bill'), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    if (!req.file) {
      return res.status(400).json({ error: 'Vendor bill image or PDF is required' });
    }

    const fileBuffer = fs.readFileSync(req.file.path);
    const mimeType = req.file.mimetype || 'image/jpeg';
    const isPdf = mimeType === 'application/pdf';

    // Load tenant's inventory & suppliers for smart matching
    const [inventoryItems, suppliers] = await Promise.all([
      Inventory.find({ tenantId }).select('_id itemName baseUnit purchaseUnit conversionFactor lastPurchaseCostPerBaseUnit').lean(),
      Supplier.find({ tenantId }).select('_id name phone').lean()
    ]);

    const billImageUrl = await uploadBillProof(req.file.path, tenantId);

    const prompt = `You are an expert Indian Kirana / Dairy / Mandi Vendor Bill & Handwritten Parchi OCR Extractor.
Extract the supplier name, bill number, invoice date, and every purchased line item from this vendor receipt/parchi.

Return ONLY valid JSON inside \`\`\`json ... \`\`\` with NO conversational text:
{
  "supplierName": "string or empty",
  "billNumber": "string or empty",
  "invoiceDate": "YYYY-MM-DD or empty",
  "confidence": 95,
  "items": [
    {
      "rawName": "Amul Taaza Toned Milk 1L",
      "qty": 25,
      "unit": "Ltr",
      "rate": 64,
      "total": 1600
    }
  ],
  "billTotal": 1600
}`;

    let parsedJson = null;
    const apiKey = process.env.GEMINI_API_KEY;

    if (apiKey && apiKey !== 'your_gemini_key_here') {
      const models = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'];
      for (const model of models) {
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{
                parts: [
                  { text: prompt },
                  { inlineData: { mimeType: isPdf ? 'application/pdf' : mimeType, data: fileBuffer.toString('base64') } }
                ]
              }],
              generationConfig: { temperature: 0.1 }
            })
          });
          if (response.ok) {
            const data = await response.json();
            const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
            const jsonMatch = txt.match(/```json\s*([\s\S]*?)```/i) || txt.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
              parsedJson = JSON.parse(jsonMatch[1] || jsonMatch[0]);
              break;
            }
          }
        } catch (e) {
          console.warn(`Bill OCR Gemini (${model}) error:`, e.message);
        }
      }
    }

    // Tesseract fallback if Gemini unavailable or failed
    if (!parsedJson && !isPdf) {
      try {
        const tRes = await Tesseract.recognize(fileBuffer, 'eng');
        const rawText = tRes?.data?.text || '';
        parsedJson = {
          supplierName: '',
          billNumber: '',
          invoiceDate: new Date().toISOString().slice(0, 10),
          confidence: 65,
          rawText,
          items: []
        };
      } catch (tErr) {
        console.warn('Tesseract bill fallback failed:', tErr.message);
      }
    }

    if (!parsedJson) {
      parsedJson = { supplierName: '', billNumber: '', invoiceDate: new Date().toISOString().slice(0, 10), confidence: 50, items: [] };
    }

    // Match supplier by fuzzy name (exact match first, then longest name match)
    const supNameLower = String(parsedJson.supplierName || '').trim().toLowerCase();
    const matchedSupplier = supNameLower
      ? (
        suppliers.find(s => s.name.toLowerCase().trim() === supNameLower) ||
        suppliers
          .filter(s => s.name.toLowerCase().includes(supNameLower) || supNameLower.includes(s.name.toLowerCase()))
          .sort((a, b) => b.name.length - a.name.length)[0] ||
        null
      )
      : null;

    // Match each extracted line item against existing Inventory catalog
    const matchedItems = (parsedJson.items || []).map(row => {
      const rawLower = String(row.rawName || '').trim().toLowerCase();
      let bestMatch = null;
      let bestScore = 0;

      for (const inv of inventoryItems) {
        const invLower = inv.itemName.toLowerCase();
        if (invLower === rawLower) { bestMatch = inv; bestScore = 100; break; }
        const words = invLower.split(/\s+/).filter(w => w.length > 2);
        const hits = words.filter(w => rawLower.includes(w)).length;
        const score = words.length > 0 ? Math.round((hits / words.length) * 90) : 0;
        if (score > bestScore && score >= 45) {
          bestScore = score;
          bestMatch = inv;
        }
      }

      const qty = Number(row.qty) || 1;
      const total = Number(row.total) || (qty * (Number(row.rate) || 0));
      const rate = Number(row.rate) || (qty > 0 ? Math.round((total / qty) * 100) / 100 : 0);

      return {
        rawName: row.rawName || '',
        inventoryId: bestMatch ? bestMatch._id : '',
        matchedItemName: bestMatch ? bestMatch.itemName : '',
        purchaseQty: qty,
        purchaseUnit: normalizeUnit(row.unit, bestMatch?.purchaseUnit || 'Kg'),
        ratePerPurchaseUnit: rate,
        lineTotal: roundCurrency(total)
      };
    });

    res.json({
      success: true,
      billImageUrl,
      supplierId: matchedSupplier?._id || '',
      detectedSupplierName: parsedJson.supplierName || '',
      billNumber: parsedJson.billNumber || '',
      invoiceDate: parsedJson.invoiceDate || new Date().toISOString().slice(0, 10),
      confidence: parsedJson.confidence || 85,
      items: matchedItems
    });
  } catch (err) {
    console.error('POST /api/inventory/ocr-parse error:', err);
    res.status(500).json({ error: err.message || 'Failed to scan vendor bill' });
  }
});

/**
 * POST /api/inventory/inward
 * Records purchase invoice, updates stock & FIFO batches, flags price spikes, updates Supplier Khata.
 */
router.post('/inward', auth, checkRole(['admin', 'manager']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const result = await recordPurchaseInward({
      tenantId,
      ...req.body,
      actorName: req.user?.name || req.user?.role || 'Admin',
      actorId: req.user?.id || null
    });
    res.status(201).json({ success: true, ...result });
  } catch (err) {
    console.error('POST /api/inventory/inward error:', err);
    res.status(400).json({ error: err.message || 'Failed to record purchase inward' });
  }
});

/**
 * GET /api/inventory/invoices
 * Lists recent purchase invoices with price-spike flags & bill photo proofs.
 */
router.get('/invoices', auth, checkRole(['admin', 'manager']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const invoices = await PurchaseInvoice.find({ tenantId })
      .populate('supplierId', 'name phone')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json({ success: true, invoices });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// 4. MANUAL ADJUSTMENT, SUB-RECIPES, BATCH PRODUCTION & DAY-END RECONCILE
// =============================================================================

/**
 * POST /api/inventory/adjust
 * Logs manual stock reduction/wastage (kitchen_accident, shelf_expiry) or stock correction.
 */
router.post('/adjust', auth, checkRole(['admin', 'manager', 'chef', 'staff']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const { inventoryId, quantity, mode = 'wastage', sourceTag = 'kitchen_accident', reason = '' } = req.body;
    if (!mongoose.Types.ObjectId.isValid(inventoryId)) {
      return res.status(400).json({ error: 'Valid inventoryId is required' });
    }
    const qty = Number(quantity);
    if (!qty || qty <= 0) return res.status(400).json({ error: 'Positive quantity is required' });

    const inv = await Inventory.findOne({ _id: inventoryId, tenantId });
    if (!inv) return res.status(404).json({ error: 'Inventory item not found' });

    const actorName = req.user?.name || req.user?.role || 'Staff';

    if (mode === 'add') {
      inv.currentStock = Math.round((inv.currentStock + qty) * 10000) / 10000;
      inv.isOutOfStock = inv.currentStock <= 0;
      await inv.save();

      await InventoryBatch.create({
        tenantId,
        inventoryId: inv._id,
        batchCode: `ADJ-${Date.now().toString().slice(-6)}`,
        source: 'manual',
        initialQty: qty,
        remainingQty: qty,
        costPerBaseUnit: inv.avgCostPerBaseUnit,
        status: 'active',
        notes: reason || 'Manual stock add',
        createdBy: actorName
      });

      await StockMovement.create({
        tenantId,
        inventoryId: inv._id,
        movementType: 'MANUAL_AUDIT_ADJUST',
        quantityDelta: qty,
        balanceAfter: inv.currentStock,
        costImpact: roundCurrency(qty * inv.avgCostPerBaseUnit),
        referenceType: 'Manual',
        notes: reason || 'Manual stock addition',
        performedBy: actorName,
        performedById: req.user?.id || null
      });
    } else {
      const cut = await deductFromInventoryFIFO({
        tenantId,
        inventoryId: inv._id,
        qtyNeeded: qty,
        movementType: sourceTag === 'shelf_expiry' ? 'SHELF_EXPIRY_WASTE' : 'WASTAGE_SPOILED',
        referenceType: 'Wastage',
        notes: reason || 'Manual wastage adjustment',
        performedBy: actorName,
        performedById: req.user?.id || null
      });

      await Wastage.create({
        tenantId,
        inventoryId: inv._id,
        sourceTag,
        quantity: qty,
        unit: inv.baseUnit,
        costLost: cut.totalCost || roundCurrency(qty * inv.avgCostPerBaseUnit),
        reason: reason || 'Manual wastage logged',
        loggedBy: actorName,
        loggedById: req.user?.id || null
      });
    }

    await syncAndBroadcastAvailability(tenantId);
    const updated = await Inventory.findById(inv._id).lean();
    res.json({ success: true, item: updated });
  } catch (err) {
    console.error('POST /api/inventory/adjust error:', err);
    res.status(500).json({ error: err.message || 'Adjustment failed' });
  }
});

router.get('/sub-recipes', auth, async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const subRecipes = await SubRecipe.find({ tenantId })
      .populate('inventoryItemId', 'itemName baseUnit currentStock avgCostPerBaseUnit')
      .populate('rawIngredients.inventoryId', 'itemName baseUnit currentStock avgCostPerBaseUnit')
      .sort({ name: 1 })
      .lean();
    res.json({ success: true, subRecipes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/sub-recipes', auth, checkRole(['admin', 'manager', 'chef']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const {
      _id,
      name,
      inventoryItemId,
      yieldQuantity,
      yieldUnit,
      rawIngredients = [],
      shelfLifeHours = 24,
      weekdayPar = 0,
      weekendPar = 0,
      notes = ''
    } = req.body;

    if (!name || !inventoryItemId || !yieldQuantity || rawIngredients.length === 0) {
      return res.status(400).json({ error: 'Name, semi-finished item, yield, and raw ingredients are required' });
    }

    let doc;
    if (_id && mongoose.Types.ObjectId.isValid(_id)) {
      doc = await SubRecipe.findOneAndUpdate(
        { _id, tenantId },
        {
          $set: {
            name: String(name).trim(),
            inventoryItemId,
            yieldQuantity: Number(yieldQuantity),
            yieldUnit: yieldUnit || 'pcs',
            rawIngredients,
            shelfLifeHours: Math.max(1, Number(shelfLifeHours) || 24),
            weekdayPar: Math.max(0, Number(weekdayPar) || 0),
            weekendPar: Math.max(0, Number(weekendPar) || 0),
            notes
          }
        },
        { new: true }
      );
    } else {
      doc = await SubRecipe.create({
        tenantId,
        name: String(name).trim(),
        inventoryItemId,
        yieldQuantity: Number(yieldQuantity),
        yieldUnit: yieldUnit || 'pcs',
        rawIngredients,
        shelfLifeHours: Math.max(1, Number(shelfLifeHours) || 24),
        weekdayPar: Math.max(0, Number(weekdayPar) || 0),
        weekendPar: Math.max(0, Number(weekendPar) || 0),
        notes
      });
    }

    await Inventory.updateOne({ _id: inventoryItemId, tenantId }, { $set: { isSemiFinished: true, category: 'Semi-Finished' } });
    res.status(201).json({ success: true, subRecipe: doc });
  } catch (err) {
    console.error('POST /api/inventory/sub-recipes error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.delete('/sub-recipes/:id', auth, checkRole(['admin', 'manager']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    await SubRecipe.deleteOne({ _id: req.params.id, tenantId });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/inventory/produce-batch
 * Deducts raw ingredients FIFO and credits semi-finished stock with custom expiry.
 */
router.post('/produce-batch', auth, checkRole(['admin', 'manager', 'chef', 'kitchen', 'staff']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const { subRecipeId, multiplier = 1, customShelfLifeHours = null } = req.body;
    const result = await produceSubRecipeBatch({
      tenantId,
      subRecipeId,
      multiplier,
      customShelfLifeHours,
      actorName: req.user?.name || req.user?.role || 'Chef',
      actorId: req.user?.id || null
    });
    res.status(201).json({ success: true, ...result });
  } catch (err) {
    console.error('POST /api/inventory/produce-batch error:', err);
    res.status(err.statusCode || 400).json({ error: err.message || 'Batch production failed' });
  }
});

/**
 * GET /api/inventory/batches?onlySemiFinished=true&expiringHours=24
 */
router.get('/batches', auth, async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const batches = await InventoryBatch.find({
      tenantId,
      status: 'active',
      remainingQty: { $gt: 0 }
    })
      .populate('inventoryId', 'itemName baseUnit isSemiFinished category avgCostPerBaseUnit')
      .sort({ expiresAt: 1, producedAt: 1 })
      .lean();

    const filtered = req.query.onlySemiFinished === 'true'
      ? batches.filter(b => b.inventoryId?.isSemiFinished)
      : batches;

    res.json({ success: true, batches: filtered });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/inventory/day-end-reconcile
 * Reconciles leftover pre-batches or perishables (WASTAGE or CARRY_FORWARD).
 */
router.post('/day-end-reconcile', auth, checkRole(['admin', 'manager', 'chef']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const { batchId, inventoryId, action, quantity, extendHours, reason } = req.body;
    const result = await reconcileDayEndBatch({
      tenantId,
      batchId,
      inventoryId,
      action,
      quantity,
      extendHours,
      reason,
      actorName: req.user?.name || req.user?.role || 'Chef',
      actorId: req.user?.id || null
    });
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('Day-end reconcile error:', err);
    res.status(400).json({ error: err.message });
  }
});

// =============================================================================
// 5. BLIND PHYSICAL STOCK AUDIT (ANTI-THEFT) & MOVEMENTS TRAIL
// =============================================================================

/**
 * GET /api/inventory/blind-audit-items
 * STRICT BLIND MODE: Never sends `currentStock` or `avgCostPerBaseUnit` so staff cannot fake counts!
 */
router.get('/blind-audit-items', auth, async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const items = await Inventory.find({ tenantId })
      .select('_id itemName category baseUnit purchaseUnit conversionFactor isSemiFinished')
      .sort({ category: 1, itemName: 1 })
      .lean();
    res.json({ success: true, items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/inventory/blind-audit
 * Staff submits shelf counts. Variance & ₹ loss are returned ONLY to Admin/Manager.
 */
router.post('/blind-audit', auth, async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const { counts, notes } = req.body;
    const auditLog = await submitBlindAudit({
      tenantId,
      counts,
      notes,
      actorName: req.user?.name || req.user?.role || 'Staff',
      actorId: req.user?.id || null
    });

    if (isSupervisorRole(req.user?.role)) {
      return res.status(201).json({ success: true, auditLog });
    }
    // Hide system variance numbers from regular staff
    return res.status(201).json({
      success: true,
      message: 'Physical count submitted to supervisor for reconciliation.',
      auditId: auditLog._id,
      itemsCounted: auditLog.items.length
    });
  } catch (err) {
    console.error('Blind audit error:', err);
    res.status(400).json({ error: err.message });
  }
});

router.get('/blind-audits', auth, checkRole(['admin', 'manager']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const logs = await BlindAuditLog.find({ tenantId }).sort({ createdAt: -1 }).limit(30).lean();
    res.json({ success: true, logs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/movements', auth, checkRole(['admin', 'manager']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const filter = { tenantId };
    if (req.query.inventoryId && mongoose.Types.ObjectId.isValid(req.query.inventoryId)) {
      filter.inventoryId = req.query.inventoryId;
    }
    const movements = await StockMovement.find(filter)
      .populate('inventoryId', 'itemName baseUnit')
      .sort({ createdAt: -1 })
      .limit(150)
      .lean();
    res.json({ success: true, movements });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// 6. DAY-CLOSE Z-REPORT (NIGHT AUDIT + NEXT DAY MANDI REORDER LIST)
// =============================================================================

router.get('/z-report', auth, checkRole(['admin', 'manager']), async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const dateStr = req.query.date || new Date().toISOString().slice(0, 10);
    const dayStart = new Date(`${dateStr}T00:00:00.000`);
    const dayEnd = new Date(`${dateStr}T23:59:59.999`);

    const [orders, wastages, inventories, suppliers, khataDues] = await Promise.all([
      Order.find({ tenantId, createdAt: { $gte: dayStart, $lte: dayEnd } }).lean(),
      Wastage.find({ tenantId, createdAt: { $gte: dayStart, $lte: dayEnd } })
        .populate('inventoryId', 'itemName baseUnit')
        .lean(),
      Inventory.find({ tenantId }).populate('defaultSupplierId', 'name phone').lean(),
      Supplier.find({ tenantId }).select('name phone currentBalance').lean(),
      KhataRecord.find({ tenantId, status: { $ne: 'settled' } }).select('borrowAmount').lean()
    ]);

    let grossSales = 0;
    let refundedAmount = 0;
    let totalCogs = 0;
    let cancelledCount = 0;
    let validOrdersCount = 0;
    const itemVelocity = new Map();

    for (const o of orders) {
      const amt = Number(o.settledAmount ?? o.total ?? o.totalAmount ?? 0);
      if (o.status === 'cancelled') {
        cancelledCount++;
        if (o.paymentStatus === 'refunded') refundedAmount += amt;
        continue;
      }
      validOrdersCount++;
      grossSales += amt;
      for (const it of o.items || []) {
        const key = it.name || 'Item';
        itemVelocity.set(key, (itemVelocity.get(key) || 0) + (Number(it.quantity) || 1));
        for (const snap of it.deductionSnapshot || []) {
          totalCogs += (Number(snap.quantity) || 0) * (Number(snap.costPerBaseUnit) || 0);
        }
      }
    }

    const totalWastageLoss = roundCurrency(wastages.reduce((s, w) => s + (Number(w.costLost) || 0), 0));
    const wastageBySource = { cancelled_order: 0, prep_leftover: 0, kitchen_accident: 0, shelf_expiry: 0 };
    for (const w of wastages) {
      if (wastageBySource[w.sourceTag] !== undefined) {
        wastageBySource[w.sourceTag] = roundCurrency(wastageBySource[w.sourceTag] + (Number(w.costLost) || 0));
      }
    }

    const mandiReorderList = inventories
      .filter(i => (Number(i.currentStock) || 0) <= (Number(i.threshold) || 0))
      .map(i => ({
        _id: i._id,
        itemName: i.itemName,
        category: i.category,
        currentStock: i.currentStock,
        threshold: i.threshold,
        baseUnit: i.baseUnit,
        purchaseUnit: i.purchaseUnit,
        dual: formatDualUnit(i.currentStock, i.baseUnit, i.purchaseUnit, i.conversionFactor),
        supplierName: i.defaultSupplierId?.name || 'Any Mandi Supplier',
        supplierPhone: i.defaultSupplierId?.phone || ''
      }));

    const topMovingDishes = Array.from(itemVelocity.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([name, qty]) => ({ name, qty }));

    const netSales = roundCurrency(grossSales - refundedAmount);
    const foodCostPct = netSales > 0 ? Math.round((totalCogs / netSales) * 1000) / 10 : 0;
    const youWillGet = roundCurrency(khataDues.reduce((s, k) => s + (Number(k.borrowAmount) || 0), 0));
    const youWillGive = roundCurrency(suppliers.reduce((s, sup) => s + Math.max(0, Number(sup.currentBalance) || 0), 0));

    res.json({
      success: true,
      date: dateStr,
      salesSummary: {
        validOrdersCount,
        cancelledCount,
        grossSales: roundCurrency(grossSales),
        refundedAmount: roundCurrency(refundedAmount),
        netSales,
        totalCogs: roundCurrency(totalCogs),
        foodCostPct,
        estimatedGrossProfit: roundCurrency(netSales - totalCogs - totalWastageLoss)
      },
      wastageSummary: {
        totalWastageLoss,
        incidentsCount: wastages.length,
        bySource: wastageBySource,
        records: wastages
      },
      khataSummary: {
        youWillGet,
        youWillGive,
        netMarketBalance: roundCurrency(youWillGet - youWillGive)
      },
      topMovingDishes,
      mandiReorderList
    });
  } catch (err) {
    console.error('GET /api/inventory/z-report error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
