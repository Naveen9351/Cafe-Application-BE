const express = require('express');
const router = express.Router();
const { body, validationResult } = require('express-validator');
const Order = require('../models/Order');
const MenuItem = require('../models/MenuItem');
const auth = require('../middleware/auth');
const checkRole = require('../middleware/checkRole');
const mongoose = require('mongoose');
const CartReservation = require('../models/CartReservation');
const {
  deductOrderInventoryIfNeeded,
  applyDispositionToOrderItem,
  cancelOrderWithDisposition
} = require('../utils/inventoryEngine');
const {
  computeTenantMenuAvailability,
  syncAndBroadcastAvailability
} = require('../utils/availabilityEngine');
const Customer = require('../models/Customer');
const Table = require('../models/Table');
const Tenant = require('../models/Tenant');
const { generateMeaningfulOrderNumber } = require('../utils/orderNumberGenerator');
const { computeFinancialTelemetry } = require('../utils/financialTelemetryEngine');
const { evaluateOperatingStatus } = require('../utils/operatingHours');
const { sendNewOrderNotification } = require('../utils/fcm');

// Helper to calculate IST (Asia/Kolkata, UTC+05:30) date boundaries
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const getIstParts = (date = new Date()) => {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  return {
    year: ist.getUTCFullYear(),
    month: ist.getUTCMonth(),
    day: ist.getUTCDate(),
    dayOfWeek: ist.getUTCDay()
  };
};

const istDayStartUtc = (year, month, day) =>
  new Date(Date.UTC(year, month, day, 0, 0, 0, 0) - IST_OFFSET_MS);

const istDayEndUtc = (year, month, day) =>
  new Date(Date.UTC(year, month, day, 23, 59, 59, 999) - IST_OFFSET_MS);

const parseIstDateBoundary = (dateStr, isEnd = false) => {
  if (!dateStr) return null;
  const match = String(dateStr).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    const [, y, m, d] = match.map(Number);
    return isEnd ? istDayEndUtc(y, m - 1, d) : istDayStartUtc(y, m - 1, d);
  }
  const parsed = new Date(dateStr);
  if (isNaN(parsed.getTime())) return null;
  const p = getIstParts(parsed);
  return isEnd ? istDayEndUtc(p.year, p.month, p.day) : istDayStartUtc(p.year, p.month, p.day);
};

// MongoDB aggregation expression matching financialTelemetryEngine.getOrderEffectiveAmount
const EFFECTIVE_ORDER_AMOUNT_EXPR = {
  $let: {
    vars: {
      baseTotal: {
        $ifNull: [
          '$finalAmount',
          { $ifNull: ['$total', { $ifNull: ['$totalAmount', { $ifNull: ['$subTotal', 0] }] }] }
        ]
      },
      discount: { $ifNull: ['$discountAmount', 0] }
    },
    in: {
      $cond: [
        { $gt: ['$$discount', 0] },
        {
          $let: {
            vars: {
              afterDisc: { $max: [0, { $subtract: ['$$baseTotal', '$$discount'] }] }
            },
            in: {
              $cond: [
                {
                  $and: [
                    { $ne: ['$settledAmount', null] },
                    { $gte: ['$settledAmount', 0] },
                    { $lte: ['$settledAmount', { $add: ['$$afterDisc', 1] }] }
                  ]
                },
                '$settledAmount',
                '$$afterDisc'
              ]
            }
          }
        },
        {
          $cond: [
            {
              $and: [
                { $ne: ['$settledAmount', null] },
                { $gt: ['$settledAmount', 0] }
              ]
            },
            '$settledAmount',
            '$$baseTotal'
          ]
        }
      ]
    }
  }
};

const getDateRangeFilter = (range, startDate, endDate) => {
  const now = new Date();
  const { year, month, day, dayOfWeek } = getIstParts(now);
  let start = null;
  let end = null;

  if (range === 'today') {
    start = istDayStartUtc(year, month, day);
    end = istDayEndUtc(year, month, day);
  } else if (range === 'yesterday') {
    start = istDayStartUtc(year, month, day - 1);
    end = istDayEndUtc(year, month, day - 1);
  } else if (range === 'this_week') {
    const diff = day - dayOfWeek + (dayOfWeek === 0 ? -6 : 1); // Monday start in IST
    start = istDayStartUtc(year, month, diff);
    end = istDayEndUtc(year, month, day);
  } else if (range === 'last_7_days' || range === '7d') {
    start = istDayStartUtc(year, month, day - 6);
    end = istDayEndUtc(year, month, day);
  } else if (range === '30d') {
    start = istDayStartUtc(year, month, day - 29);
    end = istDayEndUtc(year, month, day);
  } else if (range === 'this_month') {
    start = istDayStartUtc(year, month, 1);
    end = istDayEndUtc(year, month + 1, 0);
  } else if (range === 'custom' || startDate || endDate) {
    if (startDate && endDate) {
      start = parseIstDateBoundary(startDate, false);
      end = parseIstDateBoundary(endDate, true);
    } else if (startDate) {
      start = parseIstDateBoundary(startDate, false);
      end = parseIstDateBoundary(startDate, true);
    } else if (endDate) {
      start = new Date('2020-01-01T00:00:00.000Z');
      end = parseIstDateBoundary(endDate, true);
    }
  }

  if (start && end) {
    return { createdAt: { $gte: start, $lte: end } };
  } else if (start) {
    return { createdAt: { $gte: start } };
  } else if (end) {
    return { createdAt: { $lte: end } };
  }
  return {};
};

// CREATE Order (Public or Staff)
router.post(
  '/',
  [
    body('items').isArray().notEmpty().withMessage('Items array is required'),
    body('tenantId').notEmpty().withMessage('Tenant ID is required')
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    try {
      const { items, tableNumber, tenantId, customerDetails, paymentStatus, status } = req.body;

      // 0. Validate Tenant ID format
      if (!mongoose.Types.ObjectId.isValid(tenantId)) {
        return res.status(400).json({ error: 'Invalid Tenant ID format' });
      }

      // 0.5 Check Subscription Limits & Active Status
      const Tenant = require('../models/Tenant');
      const tenant = await Tenant.findById(tenantId);

      if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

      // Check if subscription or services are paused/disabled
      const isSubActive = tenant.subscription && tenant.subscription.isActive !== false;
      const isExpired = tenant.subscription && tenant.subscription.endDate && new Date() > new Date(tenant.subscription.endDate);
      const isTenantSuspended = tenant.status === 'inactive' || tenant.status === 'suspended';

      if (!isSubActive || isExpired || isTenantSuspended) {
        return res.status(403).json({
          error: 'QR ordering service for this restaurant is temporarily paused. Please contact the staff at the counter.',
          isServicePaused: true
        });
      }

      // Block public customer QR orders when cafe is marked Closed for Business / outside operating hours
      if (!req.header('x-auth-token')) {
        const opStatus = evaluateOperatingStatus(tenant.settings?.operatingHours);
        if (opStatus.isClosed) {
          return res.status(403).json({
            error: opStatus.message,
            isServicePaused: true,
            isCafeClosed: true,
            operatingStatus: opStatus
          });
        }
      }

      // Monthly Reset Logic
      const thirtyDays = 30 * 24 * 60 * 60 * 1000;
      if (new Date() - new Date(tenant.subscription.startDate) > thirtyDays) {
        tenant.subscription.orderCount = 0;
        tenant.subscription.startDate = new Date();
      }

      // Check Order Limit
      if (tenant.subscription.orderLimit <= tenant.subscription.orderCount) {
        return res.status(403).json({ error: 'Monthly order limit reached. Upgrade plan.' });
      }

      let resolvedTableNumber = tableNumber || 'Counter';
      let originalTableNumber = null;
      let mergedIntoTarget = null;

      // Normalize Payment Method (UPI vs Cash) if provided
      let normalizedPaymentMethod = null;
      if (req.body.paymentMethod && typeof req.body.paymentMethod === 'string' && req.body.paymentMethod.trim() !== '') {
        const lower = req.body.paymentMethod.toLowerCase().trim();
        if (lower === 'cash' || lower === 'counter') normalizedPaymentMethod = 'Cash';
        else if (lower === 'upi' || lower === 'qr' || lower === 'online') normalizedPaymentMethod = 'UPI';
        else if (lower === 'card' || lower === 'debit' || lower === 'credit') normalizedPaymentMethod = 'Card';
        else normalizedPaymentMethod = req.body.paymentMethod.trim();
      }

      // 1. Fetch all items (Security: Verify prices server-side)
      const cleanItemId = (raw) => {
        if (!raw) return '';
        const str = String(raw).trim();
        return str.includes('_') ? str.split('_')[0] : str;
      };

      const isOpenItemCheck = (i) => {
        const rawId = String(i.id || i.itemId || i.item || i._id || '');
        return Boolean(
          i.isOpenItem ||
          i.isCustom ||
          i.isOpenMenu ||
          i.isPosOnly ||
          rawId.startsWith('open') ||
          rawId.startsWith('custom') ||
          !mongoose.Types.ObjectId.isValid(cleanItemId(rawId))
        );
      };

      const itemIds = items
        .map(i => cleanItemId(i.id || i.itemId || i.item || i._id))
        .filter(id => id && mongoose.Types.ObjectId.isValid(id));

      let dbItems = [];
      if (itemIds.length > 0) {
        dbItems = await MenuItem.find({
          _id: { $in: itemIds },
          tenantId: tenantId
        });
      }

      // Fallback: Match by name if ID was client-generated or changed
      if (dbItems.length === 0) {
        try {
          const clientNames = items
            .map(i => (i.name || '').replace(/\s*\([^)]*\)/, '').trim())
            .filter(Boolean);

          if (clientNames.length > 0) {
            dbItems = await MenuItem.find({
              tenantId: tenantId,
              name: { $in: clientNames }
            });
          }
        } catch (e) {
          console.warn('Item fallback matching failed in order creation:', e.message);
        }
      }

      const hasOpenItems = items.some(isOpenItemCheck) || items.every(i => i.name && (i.price !== undefined && i.price !== null));
      if (dbItems.length === 0 && !hasOpenItems) {
        return res.status(400).json({ error: 'Invalid items or items not found for this tenant' });
      }

      // 2. Calculate Totals with Shift-Based Dynamic Pricing & Discount Support
      let isNightShiftActive = false;
      try {
        if (tenant && tenant.settings && (tenant.settings.enableNightMenu || tenant.settings.nightMenuEnabled)) {
          const startStr = tenant.settings.nightMenuStart || '22:00';
          const endStr = tenant.settings.nightMenuEnd || '05:00';
          const now = new Date();
          const currentMinutes = now.getHours() * 60 + now.getMinutes();

          const [sH, sM] = startStr.split(':').map(Number);
          const [eH, eM] = endStr.split(':').map(Number);
          const startMinutes = (sH || 0) * 60 + (sM || 0);
          const endMinutes = (eH || 0) * 60 + (eM || 0);

          if (startMinutes > endMinutes) {
            isNightShiftActive = currentMinutes >= startMinutes || currentMinutes < endMinutes;
          } else {
            isNightShiftActive = currentMinutes >= startMinutes && currentMinutes < endMinutes;
          }
        }
      } catch (err) {
        console.warn('Error determining shift pricing:', err.message);
      }

      let subTotal = 0;
      const orderItems = [];

      for (const clientItem of items) {
        const cId = cleanItemId(clientItem.id || clientItem.itemId || clientItem.item || clientItem._id || '');
        const clientName = (clientItem.name || '').replace(/\s*\([^)]*\)/, '').trim().toLowerCase();

        let dbItem = dbItems.find(i => i._id.toString() === cId);
        if (!dbItem && clientName) {
          dbItem = dbItems.find(i => (i.name || '').trim().toLowerCase() === clientName);
        }
        if (!dbItem && dbItems.length > 0 && (!cId || !mongoose.Types.ObjectId.isValid(cId))) {
          // Strict exact name match only - never loose substring .includes() to prevent "Tea" and "Ice Tea" collision
          dbItem = dbItems.find(i => (i.name || '').trim().toLowerCase() === clientName);
        }

        if (dbItem) {
          const quantity = clientItem.quantity || 1;
          
          // Apply Shift Dynamic Pricing: Use nightPrice if night shift is currently active
          let basePrice = dbItem.price;
          if (isNightShiftActive && dbItem.nightPrice && Number(dbItem.nightPrice) > 0) {
            basePrice = Math.round(Number(dbItem.nightPrice));
          }

          // Apply Item Discount if active
          if (dbItem.discount && dbItem.discount.isDiscounted) {
            if (dbItem.discount.type === 'percentage') {
              basePrice = Math.max(0, Math.round(basePrice * (1 - dbItem.discount.value / 100)));
            } else if (dbItem.discount.type === 'amount') {
              basePrice = Math.max(0, basePrice - dbItem.discount.value);
            }
          }

          let selectedVariant = null;
          if (clientItem.variant && clientItem.variant.name) {
            selectedVariant = clientItem.variant;
            basePrice = clientItem.variant.price;
          }

          const selectedAddons = clientItem.addons || [];
          let addonsTotal = 0;
          selectedAddons.forEach(ad => {
            addonsTotal += ad.price || 0;
          });

          const itemTotal = (basePrice + addonsTotal) * quantity;
          subTotal += itemTotal;

          const isItemDirect = Boolean(req.body.isDirect || clientItem.isDirect);
          const itemStatus = isItemDirect ? 'served' : (status === 'preparing' ? 'preparing' : (clientItem.itemStatus || 'pending'));
          const itemIsPaid = Boolean(clientItem.isPaid || paymentStatus === 'paid');

          orderItems.push({
            item: dbItem._id,
            name: dbItem.name,
            quantity: quantity,
            price: basePrice + addonsTotal,
            variant: selectedVariant,
            addons: selectedAddons,
            specialNotes: clientItem.specialNotes || clientItem.notes || '',
            itemStatus,
            isPaid: itemIsPaid,
            paidAt: itemIsPaid ? new Date() : null,
            itemPaymentMethod: itemIsPaid ? (clientItem.itemPaymentMethod || normalizedPaymentMethod || 'Cash') : null,
            isDirect: isItemDirect
          });
        } else if (clientItem.name && (clientItem.price !== undefined && clientItem.price !== null)) {
          // Fallback / Open Emergency Item Support (off-menu items, cigarettes, custom counter charges)
          const quantity = Number(clientItem.quantity) || 1;
          const basePrice = Math.max(0, Number(clientItem.price) || 0);
          const itemTotal = basePrice * quantity;
          subTotal += itemTotal;

          const isItemDirect = Boolean(req.body.isDirect || clientItem.isDirect);
          const itemStatus = isItemDirect ? 'served' : (status === 'preparing' ? 'preparing' : (clientItem.itemStatus || 'pending'));
          const itemIsPaid = Boolean(clientItem.isPaid || paymentStatus === 'paid');

          orderItems.push({
            name: String(clientItem.name).trim(),
            quantity: quantity,
            price: basePrice,
            variant: null,
            addons: [],
            specialNotes: clientItem.specialNotes || clientItem.notes || '',
            itemStatus,
            isPaid: itemIsPaid,
            paidAt: itemIsPaid ? new Date() : null,
            itemPaymentMethod: itemIsPaid ? (clientItem.itemPaymentMethod || normalizedPaymentMethod || 'Cash') : null,
            isDirect: isItemDirect
          });
        }
      }

      const taxRate = 0; // Prices are all-inclusive / No extra GST added
      const taxAmount = 0;
      const total = Math.round(subTotal * 100) / 100;

      // Calculate loyalty points (5% cashback)
      const pointsEarned = Math.round(subTotal * 0.05);

      // Handle customer loyalty & CRM update if phone provided
      if (customerDetails && customerDetails.phone) {
        try {
          const cleanPhone = String(customerDetails.phone).replace(/[^0-9]/g, '');
          let customer = await Customer.findOne({ tenantId, phone: cleanPhone });
          if (!customer) {
            customer = new Customer({
              tenantId,
              name: customerDetails.name || 'Walk-in Customer',
              phone: cleanPhone,
              loyaltyPoints: pointsEarned,
              totalSpent: total,
              visitCount: 1,
              isPhoneVerified: Boolean(customerDetails.isPhoneVerified),
              firstVisit: new Date(),
              lastVisit: new Date()
            });
          } else {
            if (customerDetails.name && customerDetails.name !== 'Guest' && customerDetails.name !== 'Walk-in Customer') {
              customer.name = customerDetails.name;
            }
            if (customerDetails.isPhoneVerified) {
              customer.isPhoneVerified = true;
            }
            customer.loyaltyPoints += pointsEarned;
            customer.totalSpent += total;
            customer.visitCount += 1;
            customer.lastVisit = new Date();
          }
          await customer.save();
        } catch (crmErr) {
          console.error('Loyalty/CRM update error:', crmErr);
        }
      }

      const initialPaidAmount = orderItems.reduce((acc, it) => it.isPaid ? acc + (Number(it.price) * (Number(it.quantity) || 1)) : acc, 0);
      let calculatedPaymentStatus = paymentStatus || (initialPaidAmount >= total && total > 0 ? 'paid' : (initialPaidAmount > 0 ? 'partial' : 'pending'));
      const finalStatus = req.body.isDirect ? 'served' : (status || 'pending');

      // 2.5 Concurrency & Real-Time Stock Cap Check (before creating order)
      try {
        const { items: availMap } = await computeTenantMenuAvailability(tenantId, {
          excludeSessionId: req.body.sessionId || null
        });
        const requestedByKey = new Map();
        for (const oi of orderItems) {
          if (!oi.item) continue;
          const mId = String(oi.item);
          const vName = String(oi.variant?.name || 'Default').trim() || 'Default';
          const key = `${mId}::${vName}`;
          const prev = requestedByKey.get(key) || { mId, vName, name: oi.name, qty: 0 };
          prev.qty += Number(oi.quantity) || 1;
          requestedByKey.set(key, prev);
        }

        for (const reqEntry of requestedByKey.values()) {
          const dishAvail = availMap[reqEntry.mId];
          if (!dishAvail || !dishAvail.trackingEnabled || !dishAvail.auto86Enabled) continue;
          const varAvail = dishAvail.variants?.[reqEntry.vName] || dishAvail;
          if (varAvail.maxPortions !== null && varAvail.maxPortions !== undefined && reqEntry.qty > varAvail.maxPortions) {
            return res.status(409).json({
              success: false,
              code: 'INSUFFICIENT_STOCK',
              error: `Stock update: Ab sirf ${varAvail.maxPortions} ${reqEntry.name} available hain. Kripya cart refresh karein.`,
              maxPortions: varAvail.maxPortions
            });
          }
        }
      } catch (availErr) {
        console.warn('Pre-order stock availability check warning:', availErr.message);
      }

      // 3. Create Order with Meaningful Compact ID (e.g. NAV-2204)
      const effectiveCustName = customerDetails?.name || req.body.customerName || 'Guest';
      const baseOrderNumber = req.body.orderNumber || generateMeaningfulOrderNumber({
        customerName: effectiveCustName,
        date: new Date()
      });

      // Strict Zero-Collision Check: Ensure orderNumber is 100% unique for this tenant
      let uniqueOrderNumber = baseOrderNumber;
      let collisionIndex = 1;
      while (await Order.exists({ tenantId, orderNumber: uniqueOrderNumber })) {
        uniqueOrderNumber = `${baseOrderNumber}-${collisionIndex}`;
        collisionIndex++;
      }

      // Calculate Round Number for Table (current active rounds + 1)
      let resolvedRound = req.body.roundNumber ? Number(req.body.roundNumber) : null;
      if (!resolvedRound && tableNumber && tableNumber !== 'Takeaway' && tableNumber !== 'Counter' && tableNumber !== 'Walk-in') {
        try {
          const cleanTbl = String(tableNumber).replace(/^Table\s*/i, '').trim();
          const escapedTbl = cleanTbl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const activeCount = await Order.countDocuments({
            tenantId,
            $or: [
              { tableNumber: cleanTbl },
              { tableNumber: { $regex: new RegExp(`^Table\\s*${escapedTbl}$`, 'i') } },
              { table: cleanTbl },
              { table: { $regex: new RegExp(`^Table\\s*${escapedTbl}$`, 'i') } }
            ],
            status: { $in: ['pending', 'confirmed', 'preparing', 'ready', 'served'] }
          });
          resolvedRound = activeCount + 1;
        } catch (e) {
          resolvedRound = 1;
        }
      } else if (!resolvedRound) {
        resolvedRound = 1;
      }

      const incomingDiscount = Math.max(0, Number(req.body.discountAmount) || 0);
      const resolvedSettledAmount = req.body.settledAmount !== undefined && req.body.settledAmount !== null
        ? Number(req.body.settledAmount)
        : (calculatedPaymentStatus === 'paid' ? Math.max(0, total - incomingDiscount) : undefined);

      const newOrder = new Order({
        tenantId,
        orderNumber: uniqueOrderNumber,
        tableNumber: resolvedTableNumber || 'Counter',
        originalTable: originalTableNumber,
        mergedInto: mergedIntoTarget,
        roundNumber: resolvedRound,
        items: orderItems,
        subTotal,
        taxAmount,
        total,
        discountAmount: incomingDiscount,
        discountReason: req.body.discountReason || '',
        paidAmount: resolvedSettledAmount !== undefined ? resolvedSettledAmount : initialPaidAmount,
        settledAmount: resolvedSettledAmount,
        // Preserve payment method for paid, partial, and khata orders; remain null only for unpaid non-khata KOTs
        paymentMethod: (
          calculatedPaymentStatus === 'paid' ||
          calculatedPaymentStatus === 'partial' ||
          calculatedPaymentStatus === 'khata' ||
          (normalizedPaymentMethod && normalizedPaymentMethod.toLowerCase().includes('khata'))
        )
          ? (normalizedPaymentMethod || 'Cash')
          : null,
        orderType: req.body.orderType || (tableNumber === 'Takeaway' || tableNumber === 'Counter' ? 'takeaway' : 'dine_in'),
        customerDetails: customerDetails || {},
        notes: req.body.notes || req.body.specialInstructions || '',
        status: finalStatus,
        paymentStatus: calculatedPaymentStatus,
        loyaltyPointsEarned: pointsEarned,
        estimatedTime: req.body.estimatedTime ? Number(req.body.estimatedTime) : null
      });

      await newOrder.save();

      // Strict Stage Rule:
      // - Stage 1 (pending QR order) = ZERO shelf stock deduction (only virtual hold until accepted)
      // - Stage 2+ (POS KOT / Quick Bill / preparing / served) = Atomic idempotent deduction
      if (finalStatus !== 'pending') {
        await deductOrderInventoryIfNeeded(newOrder, {
          actorName: req.body.staffName || 'POS Counter',
          sessionId: req.body.sessionId || null
        }).catch(err => console.error('Order stock deduction error:', err.message));
      } else {
        if (req.body.sessionId) {
          await CartReservation.deleteMany({ tenantId, sessionId: String(req.body.sessionId) }).catch(() => {});
        }
        await syncAndBroadcastAvailability(tenantId).catch(() => {});
      }

      // Increment Tenant Order Count atomically
      Tenant.updateOne({ _id: tenantId }, { $inc: { 'subscription.orderCount': 1 } }).exec().catch(() => {});

      // 4. Emit Socket Event
      if (global.io) {
        global.io.to(tenantId.toString()).emit('newOrder', newOrder);
      }

      // 5. Send FCM Push Notification (non-blocking)
      sendNewOrderNotification(tenantId, newOrder).catch(() => {});

      res.status(201).json(newOrder);

    } catch (err) {
      console.error('Create order error:', err);
      res.status(500).json({ error: 'Server error: ' + err.message });
    }
  }
);

// GET Active Order for Table/Phone (Public - for Customer Menu Dashboard)
router.get('/active-session', async (req, res) => {
  try {
    const { tableNumber, tenantId, phone, sessionIds } = req.query;

    const recentWindow = new Date(Date.now() - 4 * 60 * 60 * 1000);
    let queryConditions = {
      status: { $in: ['pending', 'confirmed', 'preparing', 'ready', 'served'] },
      createdAt: { $gte: recentWindow }
    };

    if (tenantId) {
      queryConditions.tenantId = tenantId;
    }

    const cleanTbl = tableNumber ? String(tableNumber).replace(/^Table\s*/i, '').trim() : '';
    const tableFilter = cleanTbl ? {
      $or: [
        { tableNumber: cleanTbl },
        { tableNumber: `Table ${cleanTbl}` },
        { tableNumber: tableNumber }
      ]
    } : null;

    // Focus strictly on the authenticated customer or this device's placed session orders
    if (phone) {
      const cleanPhone = String(phone).replace(/[^0-9]/g, '');
      const last10 = cleanPhone.length > 10 ? cleanPhone.slice(-10) : cleanPhone;
      const phoneFilters = [
        { 'customerDetails.phone': { $regex: last10, $options: 'i' } },
        { 'customerDetails.phone': cleanPhone },
        { 'customerDetails.phone': `+91${last10}` }
      ];
      if (tableFilter && tableNumber !== 'Takeaway' && tableNumber !== 'Counter' && tableNumber !== 'Online Order') {
        queryConditions.$and = [
          { $or: phoneFilters },
          tableFilter
        ];
      } else {
        queryConditions.$or = phoneFilters;
      }
    } else if (sessionIds) {
      const ids = String(sessionIds)
        .split(',')
        .map(s => s.trim())
        .filter(id => mongoose.Types.ObjectId.isValid(id));
      if (ids.length > 0) {
        if (tableFilter && tableNumber !== 'Takeaway' && tableNumber !== 'Counter' && tableNumber !== 'Online Order') {
          queryConditions.$and = [
            { _id: { $in: ids } },
            tableFilter
          ];
        } else {
          queryConditions._id = { $in: ids };
        }
      } else {
        return res.json(null);
      }
    } else {
      // Unauthenticated visitor scanning a table who hasn't placed any order on this device
      return res.json(null);
    }

    const activeOrder = await Order.findOne(queryConditions)
      .sort({ createdAt: -1 })
      .populate('tenantId', 'name address phone settings')
      .lean();

    if (!activeOrder) {
      return res.json(null);
    }

    // Attach active/unsettled session orders belonging to this customer/device
    let sessionFilter = {
      tenantId: activeOrder.tenantId?._id || activeOrder.tenantId,
      status: { $in: ['pending', 'confirmed', 'preparing', 'ready', 'served'] },
      paymentStatus: { $ne: 'paid' },
      createdAt: { $gte: recentWindow }
    };

    if (activeOrder.customerDetails?.phone) {
      sessionFilter['customerDetails.phone'] = activeOrder.customerDetails.phone;
    } else if (sessionIds) {
      const ids = String(sessionIds).split(',').map(s => s.trim()).filter(id => mongoose.Types.ObjectId.isValid(id));
      sessionFilter._id = { $in: ids };
    } else {
      sessionFilter._id = activeOrder._id;
    }

    if (activeOrder.tableNumber) {
      const ordClean = String(activeOrder.tableNumber).replace(/^Table\s*/i, '').trim();
      sessionFilter.$or = [
        { tableNumber: ordClean },
        { tableNumber: `Table ${ordClean}` },
        { tableNumber: activeOrder.tableNumber }
      ];
    }

    const sessionOrders = await Order.find(sessionFilter).sort({ createdAt: 1 }).lean();

    const responseOrder = { ...activeOrder };
    responseOrder.sessionOrders = sessionOrders.length > 0 ? sessionOrders : [{ ...activeOrder }];

    res.json(responseOrder);
  } catch (err) {
    console.error('Get active session order error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET Single Order Status (Public - for Order Tracking)
router.get('/status/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid Order ID' });
    }

    const order = await Order.findById(req.params.id)
      .populate('tenantId', 'name address phone settings');

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const isCurrentPaid = order.paymentStatus === 'paid';
    const orderTenantId = order.tenantId?._id || order.tenantId;
    const queryConditions = [{ _id: order._id }];

    const { sessionIds } = req.query;
    if (sessionIds) {
      const ids = String(sessionIds)
        .split(',')
        .map(s => s.trim())
        .filter(s => mongoose.Types.ObjectId.isValid(s));

      if (ids.length > 0) {
        queryConditions.push({
          _id: { $in: ids },
          ...(isCurrentPaid ? { paymentStatus: 'paid' } : { paymentStatus: { $ne: 'paid' } })
        });
      }
    }

    // Automatically find all active un-settled orders for this table in the current dining session (includes Direct 'served' orders)
    if (!isCurrentPaid && order.tableNumber && !['Takeaway', 'Counter', 'Online Order', 'Walk-in'].includes(order.tableNumber)) {
      const recentWindow = new Date(Date.now() - 6 * 60 * 60 * 1000);
      queryConditions.push({
        tenantId: orderTenantId,
        tableNumber: String(order.tableNumber).trim(),
        createdAt: { $gte: recentWindow },
        status: { $in: ['pending', 'confirmed', 'preparing', 'ready', 'served', 'completed'] },
        paymentStatus: { $ne: 'paid' }
      });
    }

    const relatedOrders = await Order.find({
      $or: queryConditions,
      tenantId: orderTenantId,
      status: { $nin: ['cancelled'] }
    })
    .sort({ createdAt: 1 })
    .lean();

    const orderObj = order.toObject ? order.toObject() : order;
    orderObj.sessionOrders = relatedOrders.length > 0 ? relatedOrders : [orderObj];

    res.json(orderObj);
  } catch (err) {
    console.error("Get order status error:", err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET Customer Order History (Public - for customer history modal & page)
router.get('/history/customer', async (req, res) => {
  try {
    const { phone, tenantId, tableNumber, sessionIds } = req.query;
    
    const conditions = [];

    // 1. Phone search: check phone with regex matching last 10 digits
    if (phone) {
      const cleanPhone = String(phone).replace(/[^0-9]/g, '');
      if (cleanPhone.length >= 6) {
        const last10 = cleanPhone.length > 10 ? cleanPhone.slice(-10) : cleanPhone;
        conditions.push({ 'customerDetails.phone': { $regex: last10, $options: 'i' } });
        conditions.push({ 'customerDetails.phone': cleanPhone });
        conditions.push({ 'customerPhone': { $regex: last10, $options: 'i' } });
        conditions.push({ 'customerPhone': cleanPhone });
        conditions.push({ 'customer.phone': { $regex: last10, $options: 'i' } });
        conditions.push({ 'customer.phone': cleanPhone });
        conditions.push({ 'customerDetails.phone': `+91${last10}` });
        conditions.push({ 'customerDetails.phone': `+91 ${last10}` });
      }
    } else if (sessionIds) {
      // 2. Specific Session Order IDs (Fallback for anonymous guest devices only when not logged in)
      const ids = String(sessionIds)
        .split(',')
        .map(s => s.trim())
        .filter(id => mongoose.Types.ObjectId.isValid(id));
      if (ids.length > 0) {
        conditions.push({ _id: { $in: ids } });
      }
    }

    // Note: We deliberately DO NOT query by tableNumber alone without phone/session,
    // to strictly preserve customer privacy and prevent table QR scans from exposing past guests' orders.

    if (conditions.length === 0) {
      return res.json([]);
    }

    let query = {
      $or: conditions
    };

    // If tenantId provided and valid, filter; otherwise find across orders
    if (tenantId && mongoose.Types.ObjectId.isValid(tenantId)) {
      query.tenantId = tenantId;
    }

    let orders = await Order.find(query)
      .sort({ createdAt: -1 })
      .limit(60)
      .populate('tenantId', 'name address logo')
      .lean();

    // Fallback: If tenantId was restricted and returned 0, try without tenantId constraint for this customer phone
    if (orders.length === 0 && phone && query.tenantId) {
      delete query.tenantId;
      orders = await Order.find(query)
        .sort({ createdAt: -1 })
        .limit(60)
        .populate('tenantId', 'name address logo')
        .lean();
    }

    res.json(orders || []);
  } catch (err) {
    console.error('Customer order history fetch error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

// GET Orders (Protected - Tenant Admin/Staff)
router.get('/', auth, async (req, res) => {
  try {
    let tenantId = req.user.tenantId;

    if (req.user.role === 'super_admin' && req.query.tenantId) {
      tenantId = req.query.tenantId;
    }

    if (!tenantId && req.user.role !== 'super_admin') {
      return res.status(400).json({ error: 'Tenant context missing' });
    }

    const { 
      status, 
      paymentStatus, 
      paymentMethod, 
      table, 
      search, 
      sortBy, 
      range, 
      startDate, 
      endDate, 
      paginate, 
      page, 
      limit 
    } = req.query;

    let query = {};
    if (tenantId) query.tenantId = tenantId;

    // Status Filter
    if (status && status !== 'all') {
      query.status = status;
    }

    // Payment Status Filter
    if (paymentStatus && paymentStatus !== 'all') {
      if (paymentStatus === 'paid') {
        query.paymentStatus = 'paid';
      } else if (paymentStatus === 'unpaid') {
        query.paymentStatus = { $in: ['unpaid', 'pending', null] };
      } else {
        query.paymentStatus = paymentStatus;
      }
    }

    // Payment Method Filter
    if (paymentMethod && paymentMethod !== 'all') {
      query.paymentMethod = { $regex: new RegExp(paymentMethod, 'i') };
    }

    // Table Filter
    if (table && table !== 'all') {
      const cleanTbl = String(table).replace(/^Table\s*/i, '').trim();
      const escapedTbl = cleanTbl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [
        { tableNumber: cleanTbl },
        { tableNumber: { $regex: new RegExp(`^Table\\s*${escapedTbl}$`, 'i') } },
        { table: cleanTbl }
      ];
    }

    // Search Query (Order #, Name, Mobile Number, Table)
    if (search && String(search).trim()) {
      const q = String(search).trim();
      const escapedQ = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const numOnly = q.replace(/\D/g, '');

      // Intelligent table number extraction:
      // Handles searches like "Table 2", "table 2", "Table-2", "T2", "T-2", "Table no. 2", "2"
      const tablePrefixMatch = q.match(/^(?:table\s*(?:no\.?|#|-)?\s*|t-?\s*)(\w+)/i);
      const cleanTableCandidate = tablePrefixMatch ? tablePrefixMatch[1].trim() : (numOnly ? numOnly.trim() : null);

      const searchOr = [
        { orderNumber: { $regex: escapedQ, $options: 'i' } },
        { 'customerDetails.name': { $regex: escapedQ, $options: 'i' } },
        { 'customerDetails.phone': { $regex: escapedQ, $options: 'i' } },
        { customerName: { $regex: escapedQ, $options: 'i' } },
        { customerPhone: { $regex: escapedQ, $options: 'i' } },
        { tableNumber: { $regex: escapedQ, $options: 'i' } },
        { table: { $regex: escapedQ, $options: 'i' } },
        { originalTable: { $regex: escapedQ, $options: 'i' } }
      ];

      if (cleanTableCandidate) {
        const escCandidate = cleanTableCandidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        searchOr.push({ tableNumber: cleanTableCandidate });
        searchOr.push({ tableNumber: { $regex: new RegExp(`^(table\\s*(no\\.?|#|-)?\\s*)?0*${escCandidate}$`, 'i') } });
        searchOr.push({ tableNumber: { $regex: new RegExp(`^t-?0*${escCandidate}$`, 'i') } });
        searchOr.push({ table: cleanTableCandidate });
        searchOr.push({ originalTable: cleanTableCandidate });
      }

      // Safe $expr string comparison in case tableNumber was saved with different type
      searchOr.push({
        $expr: {
          $regexMatch: {
            input: { $toString: { $ifNull: ['$tableNumber', ''] } },
            regex: escapedQ,
            options: 'i'
          }
        }
      });
      if (cleanTableCandidate) {
        const escCandidate = cleanTableCandidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        searchOr.push({
          $expr: {
            $regexMatch: {
              input: { $toString: { $ifNull: ['$tableNumber', ''] } },
              regex: `^(table\\s*(no\\.?|#|-)?\\s*)?0*${escCandidate}$`,
              options: 'i'
            }
          }
        });
      }

      if (numOnly && numOnly.length >= 3) {
        searchOr.push({ 'customerDetails.phone': { $regex: numOnly } });
        searchOr.push({ customerPhone: { $regex: numOnly } });
      }

      if (mongoose.Types.ObjectId.isValid(q)) {
        searchOr.push({ _id: new mongoose.Types.ObjectId(q) });
      }

      if (query.$or) {
        query.$and = [
          { $or: query.$or },
          { $or: searchOr }
        ];
        delete query.$or;
      } else {
        query.$or = searchOr;
      }
    }

    // Apply Date Range Filter
    const dateFilter = getDateRangeFilter(range, startDate, endDate);
    if (dateFilter.createdAt) {
      query.createdAt = dateFilter.createdAt;
    }

    // Sort Options
    let sortOptions = { createdAt: -1 };
    if (sortBy === 'oldest') {
      sortOptions = { createdAt: 1 };
    } else if (sortBy === 'highest_amount') {
      sortOptions = { total: -1, totalAmount: -1, createdAt: -1 };
    } else if (sortBy === 'lowest_amount') {
      sortOptions = { total: 1, totalAmount: 1, createdAt: -1 };
    }

    // Paginated response if paginate=true or page is specified
    const isPaginated = paginate === 'true' || page !== undefined;
    if (isPaginated) {
      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 20));

      const total = await Order.countDocuments(query);
      const orders = await Order.find(query)
        .sort(sortOptions)
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean();

      orders.forEach(o => {
        if (!o.orderNumber) {
          o.orderNumber = generateMeaningfulOrderNumber({
            customerName: o.customerDetails?.name || o.customerName || 'Guest',
            date: o.createdAt || new Date()
          });
        }
      });

      // Build aggregation-safe match matching ALL active query filters
      const statsMatch = { ...query };
      delete statsMatch.tenantId;
      if (tenantId) {
        try {
          const objId = new mongoose.Types.ObjectId(tenantId);
          statsMatch.$and = [
            ...(Array.isArray(statsMatch.$and) ? statsMatch.$and : []),
            { $or: [{ tenantId: objId }, { tenantId: String(tenantId) }] }
          ];
        } catch (e) {
          statsMatch.tenantId = tenantId;
        }
      }

      // A valid paid order is either explicitly paymentStatus === 'paid' OR (status === 'completed' and not pending/unpaid/failed)
      const isPaidCond = {
        $or: [
          { $eq: [{ $toLower: { $ifNull: ['$paymentStatus', ''] } }, 'paid'] },
          {
            $and: [
              { $eq: ['$status', 'completed'] },
              { $not: { $in: [{ $toLower: { $ifNull: ['$paymentStatus', ''] } }, ['pending', 'unpaid', 'failed']] } }
            ]
          }
        ]
      };

      const statsAgg = await Order.aggregate([
        { $match: statsMatch },
        {
          $group: {
            _id: null,
            totalOrders: { $sum: 1 },
            completedCount: { $sum: { $cond: [isPaidCond, 1, 0] } },
            cancelledCount: { $sum: { $cond: [{ $eq: ['$status', 'cancelled'] }, 1, 0] } },
            activeCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $ne: ['$status', 'cancelled'] },
                      { $not: isPaidCond }
                    ]
                  },
                  1,
                  0
                ]
              }
            },
            pendingCount: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, 1, 0] } },
            totalSales: {
              $sum: {
                $cond: [
                  isPaidCond,
                  EFFECTIVE_ORDER_AMOUNT_EXPR,
                  0
                ]
              }
            }
          }
        }
      ]);

      const stats = statsAgg[0] || {
        totalOrders: total,
        completedCount: 0,
        cancelledCount: 0,
        activeCount: 0,
        pendingCount: 0,
        totalSales: 0
      };

      const totalCount = stats.totalOrders || total || 0;
      const completedRate = totalCount > 0 ? Math.round((stats.completedCount / totalCount) * 100) : 0;
      const cancelledRate = totalCount > 0 ? Math.round((stats.cancelledCount / totalCount) * 100) : 0;
      const aov = stats.completedCount > 0 ? Math.round(stats.totalSales / stats.completedCount) : 0;

      const summary = {
        totalOrders: totalCount,
        completedCount: stats.completedCount,
        completedRate,
        activeOrdersCount: stats.activeCount,
        pendingCount: stats.pendingCount,
        totalRevenue: stats.totalSales,
        aov,
        cancelledCount: stats.cancelledCount,
        cancelledRate
      };

      return res.json({
        orders,
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
        summary
      });
    }

    // Non-paginated fallback for callers (AdminPanel live feed, POS, etc.)
    let ordersQuery = Order.find(query).sort(sortOptions);
    if (limit !== 'all') {
      const maxLimit = parseInt(limit, 10) || 500;
      ordersQuery = ordersQuery.limit(maxLimit);
    }
    const orders = await ordersQuery.lean();
    orders.forEach(o => {
      if (!o.orderNumber) {
        o.orderNumber = generateMeaningfulOrderNumber({
          customerName: o.customerDetails?.name || o.customerName || 'Guest',
          date: o.createdAt || new Date()
        });
      }
    });

    res.json(orders);
  } catch (err) {
    console.error('Get orders error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

// POST /api/orders/:id/rate (Customer feedback & 5-star rating)
router.post('/:id/rate', async (req, res) => {
  try {
    const { id } = req.params;
    const { rating, feedback, feedbackTags } = req.body;
    const numRating = Math.max(1, Math.min(5, Number(rating) || 5));
    const order = await Order.findByIdAndUpdate(
      id,
      {
        rating: numRating,
        feedback: feedback ? String(feedback).trim() : '',
        feedbackTags: Array.isArray(feedbackTags) ? feedbackTags : [],
        ratedAt: new Date()
      },
      { new: true }
    );
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }
    res.json({ success: true, message: 'Thank you for your rating!', order });
  } catch (err) {
    console.error('Rate order error:', err);
    res.status(500).json({ error: 'Failed to record rating: ' + err.message });
  }
});

// GET Analytics with Date Range Filter (Admin & Authorized Staff)
router.get('/analytics', auth, async (req, res) => {
  try {
    // If not admin/super_admin/manager, verify user has reports or dashboard permission
    if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'manager') {
      const User = require('../models/User');
      const u = await User.findById(req.user.id).select('permissions role').lean();
      if (!u?.permissions?.access_reports && !u?.permissions?.access_dashboard) {
        return res.status(403).json({ error: 'Access denied. Reports or Dashboard permission required.' });
      }
    }
    const tenantId = req.user.tenantId || req.query.tenantId;
    if (!tenantId) return res.status(400).json({ error: 'Tenant ID required' });

    if (!mongoose.Types.ObjectId.isValid(tenantId)) {
      return res.status(400).json({ error: 'Invalid Tenant ID format' });
    }

    const { range, startDate, endDate } = req.query;
    const dateFilter = getDateRangeFilter(range || 'this_week', startDate, endDate);

    const tenantObjId = new mongoose.Types.ObjectId(tenantId);
    const tenantDoc = await Tenant.findById(tenantObjId).lean();
    const settings = tenantDoc?.settings || {};

    const tenantMatch = {
      tenantId: { $in: [tenantObjId, String(tenantId)] },
      ...(dateFilter.createdAt ? { createdAt: dateFilter.createdAt } : {})
    };

    // Retrieve full order dataset from database for the period
    const periodOrders = await Order.find(tenantMatch).lean();
    const telemetry = computeFinancialTelemetry(periodOrders, settings);

    // Trend grouping: daily gross sales from settled paid bills
    const isPaidCond = {
      $or: [
        { $eq: [{ $toLower: { $ifNull: ['$paymentStatus', ''] } }, 'paid'] },
        {
          $and: [
            { $eq: ['$status', 'completed'] },
            { $not: { $in: [{ $toLower: { $ifNull: ['$paymentStatus', ''] } }, ['pending', 'unpaid', 'failed']] } }
          ]
        }
      ]
    };

    const trendAgg = await Order.aggregate([
      { 
        $match: {
          ...tenantMatch,
          ...isPaidCond
        }
      },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "Asia/Kolkata" } },
          dailyTotal: {
            $sum: EFFECTIVE_ORDER_AMOUNT_EXPR
          },
          count: { $sum: 1 }
        }
      },
      { $sort: { _id: 1 } }
    ]);

    res.json({
      grossSales: telemetry.grossSales,
      netSales: telemetry.netSales,
      taxAmount: telemetry.taxAmount,
      totalOrders: telemetry.totalRegisteredCount,
      totalRegisteredCount: telemetry.totalRegisteredCount,
      completedOrdersCount: telemetry.completedCount,
      activeOrdersCount: telemetry.activeCount,
      cancelledOrdersCount: telemetry.cancelledCount,
      avgTicket: telemetry.avgTicket,
      netProfit: telemetry.estMargin,
      tenders: telemetry.tenders,
      dailyStats: trendAgg
    });

  } catch (err) {
    console.error("Analytics error", err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET Item-Wise & Date-Wise Sales Summary with Backend Pagination
router.get('/item-summary', auth, async (req, res) => {
  try {
    let tenantId = req.user?.tenantId || req.tenantId || req.query?.tenantId || req.header('x-tenant-id');
    if (!tenantId && req.user?.role === 'super_admin') {
      const Tenant = require('../models/Tenant');
      const defaultTenant = await Tenant.findOne().select('_id');
      if (defaultTenant) tenantId = defaultTenant._id;
    }
    if (!tenantId || !mongoose.Types.ObjectId.isValid(tenantId)) {
      return res.status(400).json({ error: 'Valid Tenant ID required' });
    }

    const {
      range = 'all',
      startDate,
      endDate,
      category = 'all',
      statusScope = 'completed',
      groupBy = 'date',
      search = '',
      sortBy = 'date_desc',
      page = 1,
      limit = 20,
      exportAll = 'false'
    } = req.query;

    const tenantObjId = new mongoose.Types.ObjectId(tenantId);

    // Build flexible IST date filter supporting today, yesterday, 7d, 30d, this_month, custom, all
    const itemDateFilter = (range && range !== 'all') ? getDateRangeFilter(range, startDate, endDate) : {};
    const createdAtFilter = itemDateFilter.createdAt || null;

    const statusMatch = statusScope === 'all'
      ? { $nin: ['cancelled'] }
      : 'completed';

    const baseMatch = {
      tenantId: tenantObjId,
      status: statusMatch,
      ...(createdAtFilter ? { createdAt: createdAtFilter } : {})
    };

    // Fetch all menu categories for this tenant so dropdown never shrinks on 0-order filters
    const menuCategoriesPromise = MenuItem.distinct('category', { tenantId: tenantObjId });

    // Order-level KPIs (total bills & total revenue across the date range)
    const orderKpiPromise = Order.aggregate([
      { $match: baseMatch },
      {
        $group: {
          _id: null,
          totalBills: { $sum: 1 },
          totalRevenue: {
            $sum: EFFECTIVE_ORDER_AMOUNT_EXPR
          }
        }
      }
    ]);

    const [menuCategoriesRaw, orderKpiAgg] = await Promise.all([menuCategoriesPromise, orderKpiPromise]);

    const totalBills = orderKpiAgg[0]?.totalBills || 0;
    const totalRevenue = Math.round(orderKpiAgg[0]?.totalRevenue || 0);
    const aov = totalBills > 0 ? Math.round(totalRevenue / totalBills) : 0;

    // Sort stage
    let sortStage = groupBy === 'item'
      ? { totalSales: -1, qty: -1 }
      : { dateKey: -1, totalSales: -1 };
    if (sortBy === 'qty_desc') {
      sortStage = groupBy === 'item' ? { qty: -1, totalSales: -1 } : { dateKey: -1, qty: -1 };
    } else if (sortBy === 'sales_desc') {
      sortStage = groupBy === 'item' ? { totalSales: -1, qty: -1 } : { dateKey: -1, totalSales: -1 };
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const isExport = exportAll === 'true';

    // Post-unwind filter (search + category)
    const postMatch = {};
    if (category && category !== 'all') {
      const escapedCat = String(category).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      postMatch.category = { $regex: new RegExp(`^${escapedCat}$`, 'i') };
    }
    if (search && String(search).trim()) {
      const escapedQ = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      postMatch.$or = [
        { itemName: { $regex: escapedQ, $options: 'i' } },
        { variantName: { $regex: escapedQ, $options: 'i' } },
        { category: { $regex: escapedQ, $options: 'i' } },
        { dateKey: { $regex: escapedQ, $options: 'i' } }
      ];
    }

    const pipeline = [
      { $match: baseMatch },
      { $unwind: '$items' },
      {
        $lookup: {
          from: 'menuitems',
          localField: 'items.item',
          foreignField: '_id',
          as: 'menuDoc'
        }
      },
      {
        $project: {
          dateKey: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } },
          itemName: {
            $trim: {
              input: {
                $ifNull: [
                  '$items.name',
                  { $ifNull: [{ $arrayElemAt: ['$menuDoc.name', 0] }, 'Unknown Item'] }
                ]
              }
            }
          },
          variantName: {
            $trim: {
              input: { $ifNull: ['$items.variant.name', ''] }
            }
          },
          category: {
            $trim: {
              input: {
                $ifNull: [
                  '$items.category',
                  { $ifNull: [{ $arrayElemAt: ['$menuDoc.category', 0] }, 'General'] }
                ]
              }
            }
          },
          qty: { $ifNull: ['$items.quantity', 1] },
          unitPrice: { $ifNull: ['$items.price', 0] },
          lineTotal: {
            $multiply: [
              { $ifNull: ['$items.quantity', 1] },
              { $ifNull: ['$items.price', 0] }
            ]
          },
          orderInfo: {
            orderNum: { $ifNull: ['$orderNumber', { $toString: '$_id' }] },
            dateKey: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } },
            createdAt: '$createdAt',
            tableNumber: '$tableNumber',
            customerName: { $ifNull: ['$customerName', '$customerDetails.name'] },
            paymentMethod: '$paymentMethod',
            orderStatus: '$status',
            variant: { $ifNull: ['$items.variant.name', ''] },
            qty: { $ifNull: ['$items.quantity', 1] },
            lineTotal: {
              $multiply: [
                { $ifNull: ['$items.quantity', 1] },
                { $ifNull: ['$items.price', 0] }
              ]
            }
          }
        }
      },
      ...(Object.keys(postMatch).length > 0 ? [{ $match: postMatch }] : []),
      {
        $group: {
          _id: groupBy === 'item'
            ? {
                itemKey: { $toLower: '$itemName' },
                variantKey: { $toLower: '$variantName' }
              }
            : {
                dateKey: '$dateKey',
                itemKey: { $toLower: '$itemName' },
                variantKey: { $toLower: '$variantName' }
              },
          dateKey: { $max: '$dateKey' },
          datesSold: { $addToSet: '$dateKey' },
          name: { $first: '$itemName' },
          variant: { $first: '$variantName' },
          category: { $first: '$category' },
          qty: { $sum: '$qty' },
          unitPrice: { $avg: '$unitPrice' },
          totalSales: { $sum: '$lineTotal' },
          orders: { $push: '$orderInfo' }
        }
      },
      {
        $facet: {
          metadata: [{ $count: 'total' }],
          totals: [
            {
              $group: {
                _id: null,
                totalUnits: { $sum: '$qty' },
                uniqueNames: { $addToSet: { $concat: ['$name', '::', '$variant'] } },
                categories: { $addToSet: '$category' }
              }
            }
          ],
          topDish: [
            {
              $group: {
                _id: { name: '$name', variant: '$variant' },
                qty: { $sum: '$qty' },
                sales: { $sum: '$totalSales' }
              }
            },
            { $sort: { qty: -1 } },
            { $limit: 1 }
          ],
          rows: [
            { $sort: sortStage },
            ...(isExport ? [] : [{ $skip: (pageNum - 1) * limitNum }, { $limit: limitNum }])
          ]
        }
      }
    ];

    const [aggResult] = await Order.aggregate(pipeline);
    const totalRows = aggResult?.metadata?.[0]?.total || 0;
    const totalPages = Math.max(1, Math.ceil(totalRows / limitNum));
    const totalsObj = aggResult?.totals?.[0] || {};
    const topDishDoc = aggResult?.topDish?.[0] || null;

    // Merge menu categories & sold item categories (deduped case-insensitively)
    const categoryMap = new Map();
    [...(menuCategoriesRaw || []), ...(totalsObj.categories || [])].forEach(c => {
      const trimmed = String(c || '').trim();
      if (!trimmed) return;
      const key = trimmed.toLowerCase();
      if (!categoryMap.has(key)) categoryMap.set(key, trimmed);
    });
    const allCategories = Array.from(categoryMap.values()).sort((a, b) => a.localeCompare(b));

    const topDishDisplay = topDishDoc
      ? (topDishDoc._id.variant ? `${topDishDoc._id.name} (${topDishDoc._id.variant})` : topDishDoc._id.name)
      : null;

    res.json({
      rows: aggResult?.rows || [],
      total: totalRows,
      page: pageNum,
      limit: limitNum,
      totalPages,
      categories: allCategories,
      kpi: {
        totalRevenue,
        totalBills,
        aov,
        totalUnits: totalsObj.totalUnits || 0,
        uniqueDishes: (totalsObj.uniqueNames || []).length,
        topDish: topDishDoc ? { name: topDishDisplay, qty: topDishDoc.qty, sales: topDishDoc.sales } : null
      }
    });
  } catch (err) {
    console.error('Item summary error:', err);
    res.status(500).json({ error: 'Failed to generate item summary' });
  }
});

// Helper to release table back to 'available' if no active orders remain on it
async function releaseTableIfEmpty(order) {
  if (!order?.tableNumber || !order?.tenantId || !Table) return;
  try {
    const remainingOrders = await Order.countDocuments({
      tenantId: order.tenantId,
      tableNumber: order.tableNumber,
      status: { $nin: ['completed', 'cancelled'] }
    });
    if (remainingOrders === 0) {
      const cleanNum = order.tableNumber.replace(/^Table\s*/i, '');
      await Table.updateMany(
        {
          tenantId: order.tenantId,
          $or: [
            { tableNumber: order.tableNumber },
            { tableNumber: `Table ${cleanNum}` },
            { tableNumber: cleanNum }
          ]
        },
        { $set: { status: 'available', customerName: '', occupiedAt: null, activeOrdersCount: 0 } }
      );
    }
  } catch (err) {
    console.warn('Table release warning:', err.message);
  }
}

// ACCEPT Pending Order (Stage 1 -> Stage 2: PREPARING) & Execute Atomic Inventory Deduction
router.put('/:id/accept', auth, checkRole(['admin', 'manager', 'cashier', 'staff', 'kitchen', 'chef']), async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid Order ID' });
    }

    const filter = { _id: req.params.id };
    if (req.user.role !== 'super_admin' && req.user.tenantId) {
      filter.tenantId = req.user.tenantId;
    }

    const order = await Order.findOne(filter);
    if (!order) return res.status(404).json({ error: 'Order not found or unauthorized' });
    if (order.status === 'cancelled') {
      return res.status(400).json({ error: 'Cannot accept a cancelled order' });
    }

    order.status = 'preparing';
    for (const item of order.items || []) {
      if (item.itemStatus === 'pending') item.itemStatus = 'preparing';
    }
    if (req.body.estimatedTime !== undefined && req.body.estimatedTime !== null) {
      order.estimatedTime = Number(req.body.estimatedTime) > 0 ? Number(req.body.estimatedTime) : null;
    }

    await order.save();

    await deductOrderInventoryIfNeeded(order, {
      actorName: req.user?.name || req.user?.role || 'Kitchen',
      actorId: req.user?.id || null
    });

    if (global.io && order.tenantId) {
      global.io.to(order.tenantId.toString()).emit('orderUpdate', order);
      global.io.to(order.tenantId.toString()).emit('ordersRefresh');
      global.io.to(order.tenantId.toString()).emit('newKOT', {
        orderId: order._id,
        orderNumber: order.orderNumber,
        tableNumber: order.tableNumber,
        items: order.items
      });
    }

    res.json({ success: true, order });
  } catch (err) {
    console.error('Accept order error:', err);
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to accept order' });
  }
});

// CANCEL Order with Item-by-Item Disposition (RESTORE vs WASTAGE) & Auto-Refund
router.put('/:id/cancel', auth, checkRole(['admin', 'manager', 'cashier']), async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid Order ID' });
    }

    const filter = { _id: req.params.id };
    if (req.user.role !== 'super_admin' && req.user.tenantId) {
      filter.tenantId = req.user.tenantId;
    }

    const order = await Order.findOne(filter);
    if (!order) return res.status(404).json({ error: 'Order not found or unauthorized' });

    const { itemDispositions = [], reason = '' } = req.body;
    const cancelRes = await cancelOrderWithDisposition(order, {
      itemDispositions,
      reason,
      actorName: req.user?.name || req.user?.role || 'Staff',
      actorId: req.user?.id || null
    });

    await releaseTableIfEmpty(cancelRes.order);

    if (global.io && cancelRes.order.tenantId) {
      global.io.to(cancelRes.order.tenantId.toString()).emit('orderUpdate', cancelRes.order);
      global.io.to(cancelRes.order.tenantId.toString()).emit('ordersRefresh');
    }

    res.json({ success: true, ...cancelRes });
  } catch (err) {
    console.error('Cancel order error:', err);
    res.status(500).json({ error: err.message || 'Failed to cancel order' });
  }
});

// UPDATE Order Status (Admin/Staff with strict Tenant Scoping)
router.put(
  '/:id/status',
  auth,
  checkRole(['super_admin', 'admin', 'manager', 'cashier', 'chef', 'kitchen', 'waiter', 'staff'], ['access_live_orders', 'access_orders', 'access_pos']),
  async (req, res) => {
  try {
    const { status, paymentStatus, paymentMethod, estimatedTime, itemDispositions, reason } = req.body;

    if (paymentStatus !== undefined || paymentMethod !== undefined) {
      const billingRoles = ['super_admin', 'admin', 'manager', 'cashier'];
      const userRole = String(req.user.role || '').toLowerCase();
      if (!billingRoles.includes(userRole) && !req.user.permissions?.access_pos) {
        return res.status(403).json({ error: 'Only Admin, Manager, Cashier, or POS-enabled staff can update payment status' });
      }
    }

    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid Order ID' });
    }

    const validStatuses = ['pending', 'confirmed', 'preparing', 'ready', 'served', 'out_for_delivery', 'completed', 'cancelled'];
    if (status && !validStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid order status value' });
    }

    const filter = { _id: req.params.id };
    if (req.user.role !== 'super_admin' && req.user.tenantId) {
      filter.tenantId = req.user.tenantId;
    }

    const existingOrder = await Order.findOne(filter);
    if (!existingOrder) return res.status(404).json({ error: 'Order not found or unauthorized' });

    if (status === 'cancelled') {
      const allowedCancelRoles = ['super_admin', 'admin', 'manager', 'cashier'];
      if (!allowedCancelRoles.includes(String(req.user.role || '').toLowerCase())) {
        return res.status(403).json({ error: 'Only Admin, Manager, or Cashier can cancel orders' });
      }

      const cancelRes = await cancelOrderWithDisposition(existingOrder, {
        itemDispositions: Array.isArray(itemDispositions) ? itemDispositions : [],
        reason: reason || '',
        actorName: req.user?.name || req.user?.role || 'Staff',
        actorId: req.user?.id || null
      });

      await releaseTableIfEmpty(cancelRes.order);

      if (global.io && cancelRes.order.tenantId) {
        global.io.to(cancelRes.order.tenantId.toString()).emit('orderUpdate', cancelRes.order);
        global.io.to(cancelRes.order.tenantId.toString()).emit('ordersRefresh');
      }

      return res.json(cancelRes.order);
    }

    if (status) existingOrder.status = status;
    if (paymentStatus) existingOrder.paymentStatus = paymentStatus;
    if (paymentMethod) existingOrder.paymentMethod = paymentMethod;
    if (estimatedTime !== undefined && estimatedTime !== null) {
      existingOrder.estimatedTime = Number(estimatedTime) > 0 ? Number(estimatedTime) : null;
    }

    if (status === 'preparing') {
      for (const item of existingOrder.items || []) {
        if (item.itemStatus === 'pending') item.itemStatus = 'preparing';
      }
    }

    const order = await existingOrder.save();

    // Deduct stock when moving out of pending (idempotent per item)
    if (order.status && order.status !== 'pending' && order.status !== 'cancelled') {
      await deductOrderInventoryIfNeeded(order, {
        actorName: req.user?.name || req.user?.role || 'Staff',
        actorId: req.user?.id || null
      }).catch(err => console.error('Status change deduction error:', err.message));
    }

    // Emit update to tenant room
    if (global.io && order.tenantId) {
      global.io.to(order.tenantId.toString()).emit('orderUpdate', order);
      global.io.to(order.tenantId.toString()).emit('ordersRefresh');
    }

    res.json(order);

  } catch (err) {
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

// MARK SPECIFIC OR ALL ITEMS AS PAID FOR A TABLE
router.put('/table/:tableNumber/pay-items', auth, checkRole(['super_admin', 'admin', 'manager', 'cashier'], 'access_pos'), async (req, res) => {
  try {
    const rawTable = String(req.params.tableNumber).trim();
    const numOnly = rawTable.replace(/[^0-9]/g, '') || rawTable;
    const { paymentMethod = 'Cash', itemsToPay = [], payAll = false } = req.body;

    let tenantId = req.user.tenantId;
    if (req.user.role === 'super_admin' && req.body.tenantId) {
      tenantId = req.body.tenantId;
    }

    const tablePattern = new RegExp(`^(${rawTable}|Table ${numOnly}|table-${numOnly}|${numOnly})$`, 'i');
    const query = {
      status: { $nin: ['completed', 'cancelled'] },
      tableNumber: { $regex: tablePattern }
    };
    if (tenantId) query.tenantId = tenantId;

    const activeOrders = await Order.find(query);
    if (!activeOrders || activeOrders.length === 0) {
      return res.status(404).json({ error: `No active orders found for Table ${rawTable}` });
    }

    const updatedOrders = [];
    let totalNewlyPaid = 0;

    for (const ord of activeOrders) {
      let orderModified = false;

      ord.items.forEach((it, idx) => {
        const shouldPay = payAll || itemsToPay.some(target => 
          String(target.orderId) === String(ord._id) && Number(target.itemIndex) === idx
        );

        if (shouldPay && !it.isPaid) {
          it.isPaid = true;
          it.paidAt = new Date();
          it.itemPaymentMethod = paymentMethod;
          orderModified = true;
          totalNewlyPaid += (Number(it.price) * (Number(it.quantity) || 1));
        }
      });

      if (orderModified) {
        const allItemsPaid = ord.items.every(it => it.isPaid);
        const someItemsPaid = ord.items.some(it => it.isPaid);

        ord.paymentStatus = allItemsPaid ? 'paid' : (someItemsPaid ? 'partial' : 'pending');

        const calculatedItemPaid = ord.items.reduce((sum, it) => it.isPaid ? sum + (Number(it.price) * (Number(it.quantity) || 1)) : sum, 0);

        const customSettled = req.body.actualAmount !== undefined && req.body.actualAmount !== null
          ? Number(req.body.actualAmount)
          : (req.body.settledAmount !== undefined && req.body.settledAmount !== null ? Number(req.body.settledAmount) : null);

        if (customSettled !== null && payAll) {
          ord.settledAmount = customSettled;
          ord.paidAmount = customSettled;
          const discount = req.body.discountAmount !== undefined
            ? Number(req.body.discountAmount)
            : (customSettled < ord.total ? (ord.total - customSettled) : 0);
          if (discount > 0) {
            ord.discountAmount = (ord.discountAmount || 0) + discount;
            ord.discountReason = req.body.discountReason || 'Settlement Concession / Round Off';
          }
          ord.paymentStatus = 'paid';
          totalNewlyPaid = customSettled;
        } else {
          ord.paidAmount = calculatedItemPaid;
        }

        if (paymentMethod) ord.paymentMethod = paymentMethod;

        await ord.save();
        updatedOrders.push(ord);

        if (global.io && ord.tenantId) {
          global.io.to(ord.tenantId.toString()).emit('orderUpdate', ord);
        }
      }
    }

    res.json({
      success: true,
      message: `Marked items as paid for Table ${rawTable}`,
      totalNewlyPaid,
      updatedOrders
    });
  } catch (err) {
    console.error('Table pay items error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

// SETTLE ALL ACTIVE ORDERS FOR A TABLE (Table Batch Settle & Free Table, with Merged Tables & Actual Amount support)
router.put('/table/:tableNumber/settle', auth, checkRole(['super_admin', 'admin', 'manager', 'cashier'], 'access_pos'), async (req, res) => {
  try {
    const rawTable = String(req.params.tableNumber).trim();
    const numOnly = rawTable.replace(/[^0-9]/g, '') || rawTable;
    const { paymentMethod, paymentStatus, actualAmount, settledAmount, mergedTables, orderIds } = req.body;

    let tenantId = req.user.tenantId;
    if (req.user.role === 'super_admin' && req.body.tenantId) {
      tenantId = req.body.tenantId;
    }

    // Build list of all tables being settled (primary + any merged tables)
    const targetTables = [rawTable];
    if (Array.isArray(mergedTables)) {
      mergedTables.forEach(t => {
        const cleanT = String(t).trim();
        if (cleanT && !targetTables.includes(cleanT)) targetTables.push(cleanT);
      });
    }

    const tablePatterns = targetTables.flatMap(t => {
      const escapedT = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const n = t.replace(/[^0-9]/g, '') || t;
      const escapedN = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const cleanNoSpaces = t.replace(/\s+/g, '');
      const escapedNoSpaces = cleanNoSpaces.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return [
        new RegExp(`^${escapedT}$`, 'i'),
        new RegExp(`^Table\\s*${escapedN}$`, 'i'),
        new RegExp(`^table-${escapedN}$`, 'i'),
        new RegExp(`^${escapedN}$`, 'i'),
        new RegExp(`^${escapedNoSpaces}$`, 'i')
      ];
    });

    const query = {
      status: { $nin: ['completed', 'cancelled'] },
      $or: tablePatterns.map(p => ({ tableNumber: { $regex: p } }))
    };
    if (tenantId) query.tenantId = tenantId;

    const shouldFreeTable = req.body.freeTable !== false && req.body.freeTable !== 'false';

    const activeOrders = await Order.find(query);
    if (!activeOrders || activeOrders.length === 0) {
      if (shouldFreeTable && tenantId && Table) {
        try {
          await Table.updateMany(
            { tenantId, isTemporary: { $ne: true }, $or: tablePatterns.map(p => ({ tableNumber: { $regex: p } })) },
            { $set: { status: 'available', currentOrder: null } }
          );
          await Table.deleteMany({
            tenantId,
            isTemporary: true,
            $or: tablePatterns.map(p => ({ tableNumber: { $regex: p } }))
          });
          if (global.io) {
            global.io.to(tenantId.toString()).emit('tablesUpdated', { tables: targetTables, status: 'available' });
          }
        } catch (tblErr) {
          console.warn('Could not reset table status:', tblErr.message);
        }
      }
      return res.status(200).json({ message: 'No active orders found for Table(s): ' + targetTables.join(', '), count: 0, settledOrders: [] });
    }

    const actualSettledAmt = actualAmount !== undefined ? Number(actualAmount) : (settledAmount !== undefined ? Number(settledAmount) : null);

    // Normalize incoming paymentMethod
    let normPaymentMethod = paymentMethod;
    if (typeof normPaymentMethod === 'string' && normPaymentMethod.trim()) {
      const low = normPaymentMethod.trim().toLowerCase();
      if (low.includes('upi') || low.includes('gpay')) normPaymentMethod = 'UPI';
      else if (low.includes('card')) normPaymentMethod = 'Card';
      else if (low.includes('khata') || low.includes('borrow') || low.includes('udhar')) normPaymentMethod = 'Khata / Borrow';
      else if (low.includes('cash')) normPaymentMethod = 'Cash';
    }

    const settledOrders = [];
    const totalOriginalSum = activeOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);

    for (let i = 0; i < activeOrders.length; i++) {
      const ord = activeOrders[i];
      if (shouldFreeTable) {
        ord.status = 'completed';
      } else {
        // Table is paid/settled but NOT cleared: Keep order active on the table with status 'served'
        if (ord.status !== 'served' && ord.status !== 'ready') {
          ord.status = 'served';
        }
      }

      // Preserve already-paid order's paymentMethod!
      // If an order was already paid (e.g., Round 1 was paid via UPI, and Round 2 is now being settled with Cash),
      // DO NOT overwrite Round 1's UPI paymentMethod with Cash.
      const isAlreadyPaid = (ord.paymentStatus === 'paid' || (ord.paidAmount && ord.paidAmount >= ord.total)) && ord.paymentMethod;

      if (!isAlreadyPaid) {
        ord.paymentStatus = paymentStatus || 'paid';
        if (normPaymentMethod) {
          ord.paymentMethod = normPaymentMethod;
        } else if (!ord.paymentMethod) {
          ord.paymentMethod = 'Cash';
        }
      } else {
        ord.paymentStatus = 'paid';
      }

      // Mark all items served; only mark items paid when order paymentStatus is 'paid'
      ord.items.forEach(it => {
        it.isPaid = ord.paymentStatus === 'paid';
        if (it.isPaid && !it.paidAt) it.paidAt = new Date();
        if (!it.itemPaymentMethod) {
          it.itemPaymentMethod = ord.paymentMethod || normPaymentMethod || 'Cash';
        }
        if (it.itemStatus !== 'served') it.itemStatus = 'served';
      });
      // Store actual settled amount separately from original total without wiping prior discount settlements
      if (actualSettledAmt !== null && !(isAlreadyPaid && shouldFreeTable && req.body.discountAmount === undefined && (Number(ord.discountAmount) || 0) > 0)) {
        if (activeOrders.length === 1) {
          ord.settledAmount = actualSettledAmt;
          ord.paidAmount = actualSettledAmt;
        } else {
          // Distribute proportionally if multiple orders were merged
          const ratio = totalOriginalSum > 0 ? (ord.total / totalOriginalSum) : (1 / activeOrders.length);
          ord.settledAmount = Math.round(actualSettledAmt * ratio);
          ord.paidAmount = ord.settledAmount;
        }

        const isKhataOrder = String(ord.paymentMethod || normPaymentMethod || '').toLowerCase().includes('khata') ||
          ['pending', 'partial', 'khata'].includes(String(ord.paymentStatus || '').toLowerCase());
        const discount = req.body.discountAmount !== undefined
          ? Number(req.body.discountAmount)
          : (!isKhataOrder && actualSettledAmt < totalOriginalSum ? (totalOriginalSum - actualSettledAmt) : 0);

        if (discount > 0) {
          if (activeOrders.length === 1) {
            ord.discountAmount = (ord.discountAmount || 0) + discount;
          } else {
            const ratio = totalOriginalSum > 0 ? (ord.total / totalOriginalSum) : (1 / activeOrders.length);
            ord.discountAmount = (ord.discountAmount || 0) + Math.round(discount * ratio);
          }
          ord.discountReason = req.body.discountReason || 'Settlement Concession / Round Off';
        }
      } else if (!isAlreadyPaid && (ord.settledAmount === undefined || ord.settledAmount === null)) {
        const expectedAfterDiscount = Math.max(0, (Number(ord.total) || 0) - (Number(ord.discountAmount) || 0));
        ord.settledAmount = expectedAfterDiscount;
        ord.paidAmount = expectedAfterDiscount;
      } else {
        // Preserve already-settled discounted amount when clearing the table
        const existingNet = Math.max(0, (Number(ord.total) || 0) - (Number(ord.discountAmount) || 0));
        if (typeof ord.settledAmount !== 'number' || isNaN(ord.settledAmount) || ((Number(ord.discountAmount) || 0) > 0 && ord.settledAmount > existingNet + 1)) {
          ord.settledAmount = existingNet;
        }
        ord.paidAmount = ord.settledAmount;
      }

      await ord.save();
      settledOrders.push(ord);

      if (global.io && ord.tenantId) {
        global.io.to(ord.tenantId.toString()).emit('orderUpdate', ord);
      }
    }

    // Enterprise Dining Session Consolidation:
    // Only consolidate if all orders have the same paymentMethod!
    // If orders have different payment methods (e.g. Order 1 = UPI, Order 2 = Cash),
    // KEEP THEM AS SEPARATE COMPLETED ORDERS so daily sales breakdown by payment method remains 100% accurate!
    const allSamePaymentMethod = activeOrders.length > 1 && activeOrders.every(o => {
      const m1 = String(o.paymentMethod || '').trim().toLowerCase();
      const m0 = String(activeOrders[0].paymentMethod || '').trim().toLowerCase();
      return m1 === m0;
    });

    if (shouldFreeTable && activeOrders.length > 1 && allSamePaymentMethod) {
      const primaryOrder = activeOrders[0];
      let combinedSubTotal = Number(primaryOrder.subTotal) || 0;
      let combinedTotal = Number(primaryOrder.total) || 0;
      let combinedTax = Number(primaryOrder.taxAmount) || 0;
      let combinedDiscount = Number(primaryOrder.discountAmount) || 0;

      let combinedSettled = Number(primaryOrder.settledAmount ?? Math.max(0, (Number(primaryOrder.total) || 0) - (Number(primaryOrder.discountAmount) || 0)));

      // Collect all items across all rounds
      const rawAllItems = [...(primaryOrder.items || [])];

      for (let i = 1; i < activeOrders.length; i++) {
        const childOrd = activeOrders[i];
        combinedSubTotal += (Number(childOrd.subTotal) || 0);
        combinedTotal += (Number(childOrd.total) || 0);
        combinedTax += (Number(childOrd.taxAmount) || 0);
        combinedDiscount += (Number(childOrd.discountAmount) || 0);
        combinedSettled += Number(childOrd.settledAmount ?? Math.max(0, (Number(childOrd.total) || 0) - (Number(childOrd.discountAmount) || 0)));

        (childOrd.items || []).forEach(it => {
          rawAllItems.push(it);
        });

        await Order.deleteOne({ _id: childOrd._id });
      }

      // Merge and consolidate identical items (same item name, same price, same variant)
      const consolidatedItems = [];
      rawAllItems.forEach(it => {
        const itName = String(it.name || it.item?.name || '').trim().toLowerCase();
        const itPrice = Number(it.price || it.item?.price || 0);
        const itVariant = it.variant?.name ? String(it.variant.name).trim().toLowerCase() : '';

        const existing = consolidatedItems.find(c => {
          const cName = String(c.name || c.item?.name || '').trim().toLowerCase();
          const cPrice = Number(c.price || c.item?.price || 0);
          const cVariant = c.variant?.name ? String(c.variant.name).trim().toLowerCase() : '';
          return cName === itName && cPrice === itPrice && cVariant === itVariant;
        });

        if (existing) {
          existing.quantity = (Number(existing.quantity) || 0) + (Number(it.quantity) || 1);
          existing.isPaid = true;
          existing.itemStatus = 'served';
          if (it.notes && !existing.notes) existing.notes = it.notes;
          if (it.specialNotes && !existing.specialNotes) existing.specialNotes = it.specialNotes;
        } else {
          const copy = typeof it.toObject === 'function' ? it.toObject() : { ...it };
          copy.quantity = Number(copy.quantity) || 1;
          copy.isPaid = true;
          copy.itemStatus = 'served';
          consolidatedItems.push(copy);
        }
      });

      primaryOrder.items = consolidatedItems;
      primaryOrder.subTotal = Math.round(combinedSubTotal * 100) / 100;
      primaryOrder.total = Math.round(combinedTotal * 100) / 100;
      primaryOrder.taxAmount = Math.round(combinedTax * 100) / 100;
      primaryOrder.discountAmount = combinedDiscount;
      const expectedCombinedNet = Math.max(0, primaryOrder.total - combinedDiscount);
      primaryOrder.paidAmount = (actualSettledAmt !== null && !(combinedDiscount > 0 && req.body.discountAmount === undefined && actualSettledAmt > expectedCombinedNet + 1))
        ? actualSettledAmt
        : (combinedDiscount > 0 ? Math.min(combinedSettled, expectedCombinedNet) : combinedSettled);
      primaryOrder.settledAmount = primaryOrder.paidAmount;
      primaryOrder.status = 'completed';
      primaryOrder.paymentStatus = paymentStatus || 'paid';
      if (!primaryOrder.paymentMethod) primaryOrder.paymentMethod = normPaymentMethod || 'Cash';

      primaryOrder.items.forEach(it => {
        it.isPaid = primaryOrder.paymentStatus === 'paid';
        it.itemStatus = 'served';
      });

      await primaryOrder.save();
      settledOrders.length = 0;
      settledOrders.push(primaryOrder);

      if (global.io && primaryOrder.tenantId) {
        global.io.to(primaryOrder.tenantId.toString()).emit('orderUpdate', primaryOrder);
        global.io.to(primaryOrder.tenantId.toString()).emit('ordersRefresh');
      }
    }

    // Free all settled tables in the Table model (and auto-delete temporary tables)
    // If shouldFreeTable is false (payment received but table not yet vacated), mark as 'billed' without clearing table!
    if (tenantId && Table) {
      try {
        if (!shouldFreeTable) {
          await Table.updateMany(
            {
              tenantId,
              $or: [
                ...tablePatterns.map(p => ({ tableNumber: { $regex: p } })),
                { mergedInto: { $in: targetTables } }
              ]
            },
            { $set: { status: 'billed' } }
          );
          if (global.io) {
            global.io.to(tenantId.toString()).emit('tablesUpdated', { tables: targetTables, status: 'billed' });
          }
        } else {
          // Auto-remove any temporary table on bill settlement
          await Table.deleteMany({
            tenantId,
            isTemporary: true,
            $or: tablePatterns.map(p => ({ tableNumber: { $regex: p } }))
          });

          // For permanent tables, reset to available and clear merged state
          await Table.updateMany(
            {
              tenantId,
              $or: [
                ...tablePatterns.map(p => ({ tableNumber: { $regex: p } })),
                { mergedInto: { $in: targetTables } }
              ]
            },
            {
              $set: {
                status: 'available',
                currentOrder: null,
                mergedInto: null,
                mergedWith: []
              }
            }
          );
          if (global.io) {
            global.io.to(tenantId.toString()).emit('tablesUpdated', { tables: targetTables, status: 'available' });
          }
        }
      } catch (tblErr) {
        console.warn('Could not update Table collection status:', tblErr.message);
      }
    }

    res.json({
      success: true,
      message: `Successfully settled ${settledOrders.length} order(s) for Table(s) ${targetTables.join(', ')}`,
      count: settledOrders.length,
      settledOrders,
      settledTables: targetTables,
      settledAmount: actualSettledAmt
    });
  } catch (err) {
    console.error('Table batch settle error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

// UPDATE/ADD Items to Existing Order (Staff / POS Running Table Tab)
router.put('/:id/items', auth, async (req, res) => {
  try {
    const { items } = req.body;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid Order ID' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Items array is required' });
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    // Fetch MenuItem details
    const itemIds = items.map(i => i.id).filter(id => mongoose.Types.ObjectId.isValid(id));
    const dbItems = await MenuItem.find({ _id: { $in: itemIds }, tenantId: order.tenantId });

    let subTotal = 0;
    const orderItems = [];

    for (const clientItem of items) {
      const dbItem = dbItems.find(i => i._id.toString() === clientItem.id);
      if (dbItem) {
        const quantity = clientItem.quantity || 1;
        let basePrice = dbItem.price;

        if (dbItem.discount && dbItem.discount.isDiscounted) {
          if (dbItem.discount.type === 'percentage') {
            basePrice = Math.max(0, Math.round(basePrice * (1 - dbItem.discount.value / 100)));
          } else if (dbItem.discount.type === 'amount') {
            basePrice = Math.max(0, basePrice - dbItem.discount.value);
          }
        }

        let selectedVariant = null;
        if (clientItem.variant && clientItem.variant.name) {
          selectedVariant = clientItem.variant;
          basePrice = clientItem.variant.price;
        }

        const selectedAddons = clientItem.addons || [];
        let addonsTotal = 0;
        selectedAddons.forEach(ad => {
          addonsTotal += ad.price || 0;
        });

        const itemTotal = (basePrice + addonsTotal) * quantity;
        subTotal += itemTotal;

        orderItems.push({
          item: dbItem._id,
          name: dbItem.name,
          quantity: quantity,
          price: basePrice + addonsTotal,
          variant: selectedVariant,
          addons: selectedAddons
        });
      } else {
        // Retain any existing items that were already in order
        const existingItem = (order.items || []).find(it => (it.item?.toString() === clientItem.id || it._id?.toString() === clientItem.id));
        if (existingItem) {
          const quantity = clientItem.quantity || existingItem.quantity || 1;
          const itemPrice = clientItem.price || existingItem.price || 0;
          subTotal += itemPrice * quantity;
          orderItems.push({
            item: existingItem.item,
            name: clientItem.name || existingItem.name,
            quantity: quantity,
            price: itemPrice,
            variant: clientItem.variant || existingItem.variant,
            addons: clientItem.addons || existingItem.addons
          });
        }
      }
    }

    const taxRate = 0; // Prices are all-inclusive / No extra GST added
    const taxAmount = 0;
    const total = Math.round(subTotal * 100) / 100;

    order.items = orderItems;
    order.subTotal = subTotal;
    order.taxAmount = taxAmount;
    order.total = total;

    await order.save();

    if (global.io && order.tenantId) {
      global.io.to(order.tenantId.toString()).emit('orderUpdate', order);
    }

    res.json(order);
  } catch (err) {
    console.error('Update order items error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

// APPEND New Items to an Existing Active Order (Used for Direct Counter additions without creating a new round)
router.post('/:id/append-items', auth, async (req, res) => {
  try {
    const { items } = req.body;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid Order ID' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Items array is required' });
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    let addedTotal = 0;
    let hasKitchenItems = false;

    for (const clientItem of items) {
      const quantity = Number(clientItem.quantity) || 1;
      const price = Number(clientItem.price) || 0;
      const itemTotal = price * quantity;
      addedTotal += itemTotal;

      const itemStatus = clientItem.itemStatus || 'served';
      if (itemStatus === 'preparing') hasKitchenItems = true;

      // Smart Item Grouping: If identical unpaid item with same status exists, merge quantities
      const clientName = String(clientItem.name || '').trim().toLowerCase();
      const existingUnpaid = (order.items || []).find(it =>
        !it.isPaid &&
        String(it.name || '').trim().toLowerCase() === clientName &&
        it.itemStatus === itemStatus &&
        JSON.stringify(it.variant || null) === JSON.stringify(clientItem.variant || null) &&
        !it.specialNotes && !clientItem.specialNotes && !clientItem.notes
      );

      if (existingUnpaid) {
        existingUnpaid.quantity += quantity;
      } else {
        order.items.push({
          item: mongoose.Types.ObjectId.isValid(clientItem.id || clientItem.itemId) ? (clientItem.id || clientItem.itemId) : undefined,
          name: clientItem.name,
          quantity,
          price,
          variant: clientItem.variant || null,
          addons: clientItem.addons || [],
          specialNotes: clientItem.specialNotes || clientItem.notes || '',
          itemStatus,
          isDirect: clientItem.isDirect !== undefined ? Boolean(clientItem.isDirect) : (itemStatus !== 'preparing'),
          isPaid: Boolean(clientItem.isPaid)
        });
      }
    }

    order.subTotal = Math.round((Number(order.subTotal || 0) + addedTotal) * 100) / 100;
    order.total = Math.round((Number(order.total || 0) + addedTotal) * 100) / 100;
    if (hasKitchenItems && order.status !== 'preparing') {
      order.status = 'preparing';
    }

    const allItemsPaid = (order.items || []).length > 0 && order.items.every(it => it.isPaid);
    const someItemsPaid = (order.items || []).some(it => it.isPaid);
    const calculatedPaid = (order.items || []).reduce(
      (sum, it) => it.isPaid ? sum + (Number(it.price) || 0) * (Number(it.quantity) || 1) : sum,
      0
    );
    if (allItemsPaid) {
      order.paymentStatus = 'paid';
    } else if (someItemsPaid || calculatedPaid > 0) {
      order.paymentStatus = 'partial';
      order.paidAmount = Math.round(calculatedPaid * 100) / 100;
    } else if (order.paymentStatus !== 'khata') {
      order.paymentStatus = 'pending';
      order.paidAmount = 0;
    }

    await order.save();

    await deductOrderInventoryIfNeeded(order, {
      actorName: req.user?.name || req.user?.role || 'POS'
    }).catch(err => console.error('Append-items stock deduction error:', err.message));

    if (global.io && order.tenantId) {
      global.io.to(order.tenantId.toString()).emit('orderUpdate', order);
      global.io.to(order.tenantId.toString()).emit('ordersRefresh');
      if (hasKitchenItems) {
        global.io.to(order.tenantId.toString()).emit('newKOT', {
          orderId: order._id,
          orderNumber: order.orderNumber,
          tableNumber: order.tableNumber,
          items: items.filter(i => i.itemStatus === 'preparing')
        });
      }
    }

    res.json(order);
  } catch (err) {
    console.error('Append items to order error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

// UPDATE Order Details / Items (Admin/Staff inline edit, quantity increment/decrement, unpaid item removal)
router.put('/:id', auth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid Order ID' });
    }

    const filter = { _id: req.params.id };
    if (req.user.role !== 'super_admin' && req.user.tenantId) {
      filter.tenantId = req.user.tenantId;
    }

    const { items, totalAmount, total, status, notes, removedItemDisposition } = req.body;
    const existingOrder = await Order.findOne(filter);
    if (!existingOrder) return res.status(404).json({ error: 'Order not found or unauthorized' });

    const updateFields = {};

    if (Array.isArray(items)) {
      const prevItems = existingOrder.items || [];
      const prevById = new Map(prevItems.map(it => [String(it._id), it]));

      // Preserve inventoryDeducted + deductionSnapshot on existing lines so edits never trigger double-deduction
      const mergedItems = items.map(it => {
        const prev = it._id ? prevById.get(String(it._id)) : null;
        if (prev) {
          return {
            ...it,
            inventoryDeducted: prev.inventoryDeducted,
            deductionSnapshot: prev.deductionSnapshot,
            itemCancelDisposition: prev.itemCancelDisposition
          };
        }
        return it;
      });

      // Handle any already-deducted items that were removed or reduced in quantity
      const newIds = new Set(mergedItems.map(it => it._id ? String(it._id) : null).filter(Boolean));
      const dispAction = removedItemDisposition?.action === 'RESTORE' ? 'RESTORE' : 'WASTAGE';
      const dispReason = removedItemDisposition?.reason || 'Removed/reduced on POS';

      for (const prev of prevItems) {
        if (!prev.inventoryDeducted) continue;
        const prevIdStr = String(prev._id);
        const updatedMatch = mergedItems.find(it => it._id && String(it._id) === prevIdStr);

        if (!newIds.has(prevIdStr)) {
          await applyDispositionToOrderItem({
            tenantId: existingOrder.tenantId,
            orderId: existingOrder._id,
            orderNumber: existingOrder.orderNumber,
            orderItem: prev,
            action: dispAction,
            reason: dispReason,
            actorName: req.user?.name || req.user?.role || 'POS',
            actorId: req.user?.id || null
          });
        } else if (updatedMatch && Number(updatedMatch.quantity) < Number(prev.quantity)) {
          // Proportional disposition for reduced quantity
          const prevQty = Math.max(1, Number(prev.quantity) || 1);
          const diffQty = prevQty - Math.max(0, Number(updatedMatch.quantity) || 0);
          const ratio = diffQty / prevQty;
          const partialClone = {
            ...prev.toObject(),
            deductionSnapshot: (prev.deductionSnapshot || []).map(s => ({
              ...s.toObject?.() || s,
              quantity: Math.round((Number(s.quantity) || 0) * ratio * 10000) / 10000
            }))
          };
          await applyDispositionToOrderItem({
            tenantId: existingOrder.tenantId,
            orderId: existingOrder._id,
            orderNumber: existingOrder.orderNumber,
            orderItem: partialClone,
            action: dispAction,
            reason: `${dispReason} (Qty reduced by ${diffQty})`,
            actorName: req.user?.name || req.user?.role || 'POS',
            actorId: req.user?.id || null
          });
          // Scale remaining snapshot down on the kept item
          updatedMatch.deductionSnapshot = (prev.deductionSnapshot || []).map(s => ({
            ...s.toObject?.() || s,
            quantity: Math.round((Number(s.quantity) || 0) * (1 - ratio) * 10000) / 10000
          }));
        }
      }

      const calculatedSubTotal = mergedItems.reduce((sum, it) => sum + ((Number(it.price) || 0) * (Number(it.quantity) || 1)), 0);
      const roundedSubTotal = Math.round(calculatedSubTotal * 100) / 100;
      updateFields.items = mergedItems;
      updateFields.subTotal = roundedSubTotal;

      const tax = Number(existingOrder.taxAmount) || 0;
      const discount = Number(existingOrder.discountAmount) || 0;
      const explicitTotal = typeof total === 'number' && !isNaN(total)
        ? total
        : (typeof totalAmount === 'number' && !isNaN(totalAmount) ? totalAmount : null);

      const resolvedTotal = explicitTotal !== null
        ? Math.round(explicitTotal * 100) / 100
        : Math.max(0, Math.round((roundedSubTotal + tax - discount) * 100) / 100);

      updateFields.total = resolvedTotal;
      updateFields.totalAmount = resolvedTotal;

      // Update paidAmount based on items' paid status
      const allItemsPaid = mergedItems.length > 0 && mergedItems.every(it => it.isPaid);
      const calculatedItemPaid = mergedItems.reduce((sum, it) => it.isPaid ? sum + (Number(it.price) * (Number(it.quantity) || 1)) : sum, 0);

      if (allItemsPaid) {
        updateFields.paidAmount = resolvedTotal;
        updateFields.settledAmount = resolvedTotal;
        updateFields.paymentStatus = 'paid';
      } else if (calculatedItemPaid > 0) {
        updateFields.paidAmount = calculatedItemPaid;
        updateFields.paymentStatus = 'partial';
      } else if (existingOrder.paymentStatus !== 'khata') {
        updateFields.paidAmount = 0;
        updateFields.paymentStatus = 'pending';
      }
    }
    if (status) updateFields.status = status;
    if (notes !== undefined) updateFields.notes = notes;

    const order = await Order.findOneAndUpdate(filter, { $set: updateFields }, { new: true });
    if (!order) return res.status(404).json({ error: 'Order not found or unauthorized' });

    if (order.status !== 'pending' && order.status !== 'cancelled') {
      await deductOrderInventoryIfNeeded(order, {
        actorName: req.user?.name || req.user?.role || 'POS',
        actorId: req.user?.id || null
      }).catch(err => console.error('Order update deduction error:', err.message));
    }

    await syncAndBroadcastAvailability(order.tenantId).catch(() => {});

    if (global.io && order.tenantId) {
      global.io.to(order.tenantId.toString()).emit('orderUpdate', order);
      global.io.to(order.tenantId.toString()).emit('orderUpdated', order);
      global.io.to(order.tenantId.toString()).emit('ordersRefresh');
    }

    res.json({ success: true, order });
  } catch (err) {
    console.error('Update order error:', err);
    res.status(500).json({ error: 'Failed to update order: ' + err.message });
  }
});

// DELETE Order — Strictly Blocked for Anti-Theft & Audit Integrity
router.delete('/:id', auth, async (req, res) => {
  return res.status(403).json({
    error: 'Orders cannot be deleted. Please cancel the order using Restore or Wastage disposition.',
    code: 'ORDER_DELETE_FORBIDDEN'
  });
});

module.exports = router;