const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Table = require('../models/Table');
const Order = require('../models/Order');
const auth = require('../middleware/auth');
const checkRole = require('../middleware/checkRole');
const checkModuleAccess = require('../middleware/checkModuleAccess');
const { MODULE_KEYS } = require('../config/subscriptionPlans');

const jwt = require('jsonwebtoken');

// GET /api/tables - Fetch all tables for the tenant (supports token or tenantId query)
router.get('/', async (req, res) => {
  try {
    let tenantId = req.query.tenantId;

    if (!tenantId && req.headers['x-auth-token']) {
      try {
        const decoded = jwt.verify(req.headers['x-auth-token'], process.env.JWT_SECRET || 'secret');
        tenantId = decoded.user?.tenantId || decoded.tenantId;
      } catch (e) {}
    }

    const filter = tenantId ? { tenantId } : {};

    let tables = await Table.find(filter).sort({ createdAt: 1, _id: 1 }).lean();

    // Auto-clear any tables previously marked 'merged' in the background without blocking GET
    if (tenantId && tables.some(t => t.status === 'merged' || t.mergedInto != null)) {
      tables = tables.map(t => (
        (t.status === 'merged' || t.mergedInto != null)
          ? { ...t, status: 'available', mergedInto: null, mergedAt: null }
          : t
      ));
      Table.updateMany(
        { tenantId, $or: [{ status: 'merged' }, { mergedInto: { $ne: null } }] },
        { $set: { status: 'available', mergedInto: null, mergedAt: null } }
      ).catch(cleanErr => console.warn('Table merge cleanup error:', cleanErr.message));
    }

    if (tenantId && tables.length === 0) {
      const initialTables = [
        { tenantId, tableNumber: '1', seatingCapacity: 4, status: 'available' },
        { tenantId, tableNumber: '2', seatingCapacity: 4, status: 'available' },
        { tenantId, tableNumber: '3', seatingCapacity: 4, status: 'available' },
        { tenantId, tableNumber: '4', seatingCapacity: 4, status: 'available' }
      ];
      try {
        tables = await Table.insertMany(initialTables);
      } catch (seedErr) {
        console.log('Seed tables fallback warning:', seedErr.message);
      }
    }

    res.json(tables);
  } catch (err) {
    console.error('Fetch tables error:', err);
    res.status(500).json({ error: 'Failed to fetch tables' });
  }
});

// POST /api/tables/temp - Create a Temporary Table / Open Tab for walk-in or floating guests
router.post('/temp', [auth, checkModuleAccess([MODULE_KEYS.TEMPORARY_TABLES, MODULE_KEYS.TABLE_QR])], async (req, res) => {
  try {
    const tenantId = req.user.tenantId || req.tenantId;
    const { customerName, customerPhone, notes, seatingCapacity } = req.body;

    if (!tenantId) {
      return res.status(400).json({ error: 'Tenant ID required' });
    }

    const cleanCustName = String(customerName || '').trim();
    if (!cleanCustName) {
      return res.status(400).json({ error: 'Customer name or Tab name is required' });
    }

    // Generate tableNumber: e.g. "Temp - Deepak" or auto-suffix if multiple active
    const baseTableNumber = `Temp - ${cleanCustName}`;
    let finalTableNumber = baseTableNumber;
    let counter = 2;

    while (await Table.findOne({
      tenantId,
      tableNumber: { $regex: new RegExp(`^${finalTableNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
    })) {
      finalTableNumber = `${baseTableNumber} (${counter++})`;
    }

    const newTempTable = new Table({
      tenantId,
      tableNumber: finalTableNumber,
      section: 'Temporary Tables',
      seatingCapacity: Number(seatingCapacity) || 4,
      status: 'available',
      isTemporary: true,
      customerName: cleanCustName,
      customerPhone: customerPhone ? String(customerPhone).trim() : '',
      notes: notes ? String(notes).trim() : ''
    });

    await newTempTable.save();

    if (global.io) {
      global.io.to(tenantId.toString()).emit('tablesUpdated', { table: newTempTable, action: 'created' });
    }

    res.status(201).json(newTempTable);
  } catch (err) {
    console.error('Create temporary table error:', err);
    res.status(500).json({ error: 'Failed to create temporary table: ' + err.message });
  }
});

// POST /api/tables - Create a new table for the tenant
router.post('/', [auth, checkRole(['admin', 'super_admin', 'manager']), checkModuleAccess([MODULE_KEYS.TABLE_QR, MODULE_KEYS.FLOOR_LAYOUT])], async (req, res) => {
  try {
    const tenantId = req.user.tenantId || req.tenantId;
    const { tableNumber, seatingCapacity, status, section } = req.body;

    if (!tenantId) {
      return res.status(400).json({ error: 'Tenant ID required' });
    }

    if (!tableNumber || String(tableNumber).trim() === '') {
      return res.status(400).json({ error: 'Table number is required' });
    }

    const cleanTableNumber = String(tableNumber).trim();

    // Check for duplicate table number within the same tenant (case-insensitive)
    const existing = await Table.findOne({
      tenantId,
      tableNumber: { $regex: new RegExp(`^${cleanTableNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
    });
    if (existing) {
      return res.status(400).json({ error: `Table "${cleanTableNumber}" already exists` });
    }

    const newTable = new Table({
      tenantId,
      tableNumber: cleanTableNumber,
      section: (section && String(section).trim()) || 'Main Hall',
      seatingCapacity: Number(seatingCapacity) || 4,
      status: status || 'available'
    });

    await newTable.save();
    res.status(201).json(newTable);
  } catch (err) {
    console.error('Create table error:', err);
    res.status(500).json({ error: 'Failed to create table: ' + err.message });
  }
});

// PUT /api/tables/:id - Update table
router.put('/:id', [auth, checkRole(['admin', 'super_admin', 'manager']), checkModuleAccess([MODULE_KEYS.TABLE_QR, MODULE_KEYS.FLOOR_LAYOUT])], async (req, res) => {
  try {
    const tenantId = req.user.tenantId || req.tenantId;
    const { tableNumber, seatingCapacity, status, section } = req.body;

    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid Table ID' });
    }

    const filter = { _id: req.params.id };
    if (req.user.role !== 'super_admin') {
      filter.tenantId = tenantId;
    }

    const updateData = {};
    if (tableNumber !== undefined) {
      const cleanTableNumber = String(tableNumber).trim();
      if (!cleanTableNumber) {
        return res.status(400).json({ error: 'Table number is required' });
      }

      // Check for duplicate table number within the same tenant
      const duplicate = await Table.findOne({
        tenantId: filter.tenantId || tenantId,
        tableNumber: { $regex: new RegExp(`^${cleanTableNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        _id: { $ne: req.params.id }
      });

      if (duplicate) {
        return res.status(400).json({ error: `Table "${cleanTableNumber}" already exists` });
      }

      updateData.tableNumber = cleanTableNumber;
    }

    if (seatingCapacity !== undefined) updateData.seatingCapacity = Number(seatingCapacity);
    if (section !== undefined) updateData.section = String(section).trim();
    if (status !== undefined) updateData.status = status;

    const updatedTable = await Table.findOneAndUpdate(filter, updateData, { new: true });
    if (!updatedTable) {
      return res.status(404).json({ error: 'Table not found or unauthorized' });
    }

    res.json(updatedTable);
  } catch (err) {
    console.error('Update table error:', err);
    res.status(500).json({ error: 'Failed to update table: ' + err.message });
  }
});

// DELETE /api/tables/:id - Delete a table (or remove temporary table)
router.delete('/:id', auth, async (req, res) => {
  try {
    const tenantId = req.user.tenantId || req.tenantId;

    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid Table ID' });
    }

    const filter = { _id: req.params.id };
    if (req.user.role !== 'super_admin') {
      filter.tenantId = tenantId;
    }

    const tableToDel = await Table.findOne(filter);
    if (!tableToDel) {
      return res.status(404).json({ error: 'Table not found or unauthorized' });
    }

    // Permanent tables require admin/super_admin/manager role; temporary tables can be dismissed by any authorized staff
    if (!tableToDel.isTemporary && !['admin', 'super_admin', 'manager'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Admin permission required to delete permanent tables' });
    }

    await Table.deleteOne({ _id: tableToDel._id });

    if (global.io && tenantId) {
      global.io.to(tenantId.toString()).emit('tablesUpdated', { deletedId: req.params.id, action: 'deleted' });
    }

    res.json({ message: 'Table deleted successfully', id: req.params.id });
  } catch (err) {
    console.error('Delete table error:', err);
    res.status(500).json({ error: 'Failed to delete table' });
  }
});

const ServiceRequest = require('../models/ServiceRequest');

// POST /api/tables/service-request - Customer calls staff or requests bill
router.post('/service-request', async (req, res) => {
  try {
    const { tableNumber, tenantId, type, customerName, customerPhone, paymentMethod, amount, notes } = req.body;

    if (!tableNumber) {
      return res.status(400).json({ error: 'Table number is required' });
    }

    if (tenantId && mongoose.Types.ObjectId.isValid(tenantId)) {
      const Tenant = require('../models/Tenant');
      const tenant = await Tenant.findById(tenantId).select('subscription status').lean();
      if (tenant) {
        const isSubActive = tenant.subscription && tenant.subscription.isActive !== false;
        const isExpired = tenant.subscription && tenant.subscription.endDate && new Date() > new Date(tenant.subscription.endDate);
        const isTenantSuspended = tenant.status === 'inactive' || tenant.status === 'suspended';

        if (!isSubActive || isExpired || isTenantSuspended) {
          return res.status(403).json({
            error: 'QR service for this restaurant is temporarily paused. Please contact the staff at the counter.',
            isServicePaused: true
          });
        }
      }
    }

    const cleanTable = String(tableNumber).trim().replace(/^Table\s*#?/i, '');
    const targetTenant = tenantId || 'default';

    // Normalize paymentMethod if provided
    let normalizedMethod = paymentMethod ? String(paymentMethod).trim() : null;
    if (normalizedMethod) {
      if (/upi/i.test(normalizedMethod)) {
        normalizedMethod = 'UPI';
      } else if (/cash/i.test(normalizedMethod)) {
        normalizedMethod = 'Cash';
      } else if (/card/i.test(normalizedMethod)) {
        normalizedMethod = 'Card';
      }
    }

    // Helper function to update unpaid orders' paymentMethod
    const updateUnpaidOrdersPaymentMethod = async (method) => {
      if (!method) return;
      try {
        const cleanTbl = cleanTable.replace(/^Table\s*/i, '').trim();
        const escTbl = cleanTbl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const orderConditions = [
          { tableNumber: cleanTbl },
          { tableNumber: `Table ${cleanTbl}` },
          { tableNumber: { $regex: new RegExp(`^Table\\s*${escTbl}$`, 'i') } }
        ];
        if (req.body.orderIds && Array.isArray(req.body.orderIds) && req.body.orderIds.length > 0) {
          const validIds = req.body.orderIds.filter(id => mongoose.Types.ObjectId.isValid(id));
          if (validIds.length > 0) {
            orderConditions.push({ _id: { $in: validIds } });
          }
        }
        const filter = {
          $or: orderConditions,
          paymentStatus: { $ne: 'paid' }
        };
        if (targetTenant && targetTenant !== 'default') {
          filter.tenantId = targetTenant;
        }
        await Order.updateMany(filter, { $set: { paymentMethod: method } });
        if (global.io && targetTenant && targetTenant !== 'default') {
          global.io.to(targetTenant.toString()).emit('orderUpdate', { tableNumber: cleanTable, paymentMethod: method });
        }
      } catch (ordUpdateErr) {
        console.error('Error updating order paymentMethod from service-request:', ordUpdateErr.message);
      }
    };

    // Anti-spam rate limit: check if same table & type requested within last 45 seconds
    const fortyFiveSecsAgo = new Date(Date.now() - 45 * 1000);
    const recentRequest = await ServiceRequest.findOne({
      tenantId: targetTenant,
      tableNumber: cleanTable,
      type: type || 'call_waiter',
      status: 'pending',
      createdAt: { $gte: fortyFiveSecsAgo }
    });

    if (recentRequest) {
      if (normalizedMethod && recentRequest.paymentMethod !== normalizedMethod) {
        recentRequest.paymentMethod = normalizedMethod;
        await recentRequest.save();
        await updateUnpaidOrdersPaymentMethod(normalizedMethod);
      }
      return res.json({
        success: true,
        alreadyActive: true,
        message: 'Staff has already been alerted! They are on their way.',
        request: recentRequest
      });
    }

    const newRequest = new ServiceRequest({
      tenantId: targetTenant,
      tableNumber: cleanTable,
      customerName: customerName || 'Guest Diner',
      customerPhone: customerPhone || '',
      type: type || 'call_waiter',
      paymentMethod: normalizedMethod || null,
      amount: Number(amount) || 0,
      notes: notes || '',
      status: 'pending'
    });

    await newRequest.save();

    // If bill requested, mark table status in DB and update unpaid order paymentMethods
    if (type === 'request_bill') {
      try {
        await Table.findOneAndUpdate(
          { tenantId: targetTenant, tableNumber: cleanTable },
          { status: 'bill_requested' }
        );
      } catch (tErr) {}

      if (normalizedMethod) {
        await updateUnpaidOrdersPaymentMethod(normalizedMethod);
      }
    }

    // Live real-time broadcast via Socket.io
    const alertPayload = {
      _id: newRequest._id,
      id: newRequest._id,
      tableNumber: cleanTable,
      tenantId: targetTenant,
      type: newRequest.type,
      customerName: newRequest.customerName,
      customerPhone: newRequest.customerPhone,
      paymentMethod: newRequest.paymentMethod,
      amount: newRequest.amount,
      notes: newRequest.notes,
      status: newRequest.status,
      createdAt: newRequest.createdAt
    };

    if (global.io) {
      // 1. Broadcast to tenant room
      if (targetTenant && targetTenant !== 'default') {
        global.io.to(targetTenant.toString()).emit('tableServiceAlert', alertPayload);
        global.io.to(targetTenant.toString()).emit('tablesUpdated');
      }
      // 2. Also emit to all connected staff sockets (fallback for unassigned rooms)
      global.io.emit('tableServiceAlert', alertPayload);
      global.io.emit('tablesUpdated');
    }

    console.log(`🛎️ Table service alert dispatched: Table ${cleanTable} - ${newRequest.type}`);

    res.status(201).json({
      success: true,
      message: type === 'request_bill' ? 'Bill requested' : 'Staff called',
      request: alertPayload
    });
  } catch (err) {
    console.error('Service request error:', err);
    res.status(500).json({ error: 'Failed to notify staff: ' + err.message });
  }
});

// GET /api/tables/service-requests - Fetch active service alerts for tenant/staff
router.get('/service-requests', async (req, res) => {
  try {
    let tenantId = req.query.tenantId;

    if (!tenantId && req.headers['x-auth-token']) {
      try {
        const decoded = jwt.verify(req.headers['x-auth-token'], process.env.JWT_SECRET || 'secret');
        tenantId = decoded.user?.tenantId || decoded.tenantId;
      } catch (e) {}
    }

    const filter = {};
    if (tenantId && tenantId !== 'all') {
      filter.tenantId = tenantId;
    }
    if (req.query.status) {
      filter.status = req.query.status;
    } else {
      filter.status = { $in: ['pending', 'attending'] };
    }

    const requests = await ServiceRequest.find(filter)
      .sort({ createdAt: -1 })
      .limit(30)
      .lean();

    res.json(requests);
  } catch (err) {
    console.error('Fetch service requests error:', err);
    res.status(500).json({ error: 'Failed to fetch service requests' });
  }
});

// PUT /api/tables/service-requests/:id - Mark request as attending or resolved
router.put('/service-requests/:id', async (req, res) => {
  try {
    const { status } = req.body;
    if (!['pending', 'attending', 'resolved'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const updated = await ServiceRequest.findByIdAndUpdate(
      req.params.id,
      { status },
      { new: true }
    );

    if (!updated) {
      return res.status(404).json({ error: 'Request not found' });
    }

    if (global.io) {
      if (updated.tenantId) {
        global.io.to(updated.tenantId.toString()).emit('tableServiceResolved', {
          id: updated._id,
          status: updated.status,
          tableNumber: updated.tableNumber
        });
      }
      global.io.emit('tableServiceResolved', {
        id: updated._id,
        status: updated.status,
        tableNumber: updated.tableNumber
      });
    }

    res.json(updated);
  } catch (err) {
    console.error('Update service request error:', err);
    res.status(500).json({ error: 'Failed to update request' });
  }
});

// POST /api/tables/merge - Merge one or more tables into a primary table
router.post('/merge', [auth, checkModuleAccess([MODULE_KEYS.TABLE_QR, MODULE_KEYS.FLOOR_LAYOUT])], async (req, res) => {
  try {
    const tenantId = req.user.tenantId || req.tenantId;
    const { primaryTable, tablesToMerge } = req.body;

    if (!tenantId) {
      return res.status(400).json({ error: 'Tenant ID is required' });
    }
    if (!primaryTable || !Array.isArray(tablesToMerge) || tablesToMerge.length === 0) {
      return res.status(400).json({ error: 'primaryTable and tablesToMerge array are required' });
    }

    const cleanPrimary = String(primaryTable).replace(/^Table\s*/i, '').trim();
    const cleanMergeList = tablesToMerge.map(t => String(t).replace(/^Table\s*/i, '').trim()).filter(Boolean);

    // 1. Update the primary table's mergedWith array
    const primaryDoc = await Table.findOne({
      tenantId,
      $or: [
        { tableNumber: cleanPrimary },
        { tableNumber: `Table ${cleanPrimary}` }
      ]
    });

    if (primaryDoc) {
      const currentMerged = primaryDoc.mergedWith || [];
      const updatedMerged = Array.from(new Set([...currentMerged, ...cleanMergeList]));
      primaryDoc.mergedWith = updatedMerged;
      await primaryDoc.save();
    }

    // 2. Clear and vacate the merged tables so they immediately become free/empty for new guests
    for (const t of cleanMergeList) {
      await Table.updateMany(
        {
          tenantId,
          $or: [
            { tableNumber: t },
            { tableNumber: `Table ${t}` }
          ]
        },
        {
          $set: {
            status: 'available',
            mergedInto: null,
            mergedAt: null,
            currentOrder: null
          }
        }
      );

      // 3. Move/alias any active orders from merged tables to primaryTable so the total bill combines
      const activeOrdersToTransfer = await Order.find({
        tenantId,
        status: { $nin: ['completed', 'cancelled'] },
        $or: [
          { tableNumber: t },
          { tableNumber: `Table ${t}` }
        ]
      });

      for (const ord of activeOrdersToTransfer) {
        if (!ord.originalTable) {
          ord.originalTable = ord.tableNumber;
        }
        ord.tableNumber = cleanPrimary;
        ord.mergedInto = cleanPrimary;
        await ord.save();
      }
    }

    if (global.io) {
      global.io.to(tenantId.toString()).emit('tablesUpdated', { action: 'merged', primaryTable: cleanPrimary, mergedTables: cleanMergeList });
      global.io.to(tenantId.toString()).emit('ordersRefresh');
    }

    res.json({
      success: true,
      message: `Tables [${cleanMergeList.join(', ')}] successfully merged into Table ${cleanPrimary}`,
      primaryTable: cleanPrimary,
      mergedTables: cleanMergeList
    });
  } catch (err) {
    console.error('Table merge error:', err);
    res.status(500).json({ error: 'Failed to merge tables: ' + err.message });
  }
});

// POST /api/tables/move - Move all orders from sourceTable to empty targetTable
router.post('/move', [auth, checkModuleAccess([MODULE_KEYS.TABLE_QR, MODULE_KEYS.FLOOR_LAYOUT])], async (req, res) => {
  try {
    const tenantId = req.user.tenantId || req.tenantId;
    const { sourceTable, targetTable } = req.body;

    if (!tenantId) {
      return res.status(400).json({ error: 'Tenant ID is required' });
    }
    if (!sourceTable || !targetTable) {
      return res.status(400).json({ error: 'sourceTable and targetTable are required' });
    }

    const cleanSource = String(sourceTable).replace(/^Table\s*/i, '').trim();
    const cleanTarget = String(targetTable).replace(/^Table\s*/i, '').trim();

    if (cleanSource.toLowerCase() === cleanTarget.toLowerCase()) {
      return res.status(400).json({ error: 'Source and target table cannot be the same' });
    }

    // 1. Find all active orders for the source table
    const activeOrders = await Order.find({
      tenantId,
      status: { $nin: ['completed', 'cancelled'] },
      $or: [
        { tableNumber: cleanSource },
        { tableNumber: `Table ${cleanSource}` }
      ]
    });

    if (activeOrders.length === 0) {
      return res.status(400).json({ error: `Table ${cleanSource} has no active orders to move` });
    }

    for (const ord of activeOrders) {
      if (!ord.originalTable) {
        ord.originalTable = ord.tableNumber;
      }
      ord.tableNumber = cleanTarget;
      if (ord.mergedInto && ord.mergedInto.toLowerCase() === cleanSource.toLowerCase()) {
        ord.mergedInto = cleanTarget;
      }
      await ord.save();
    }

    // 2. Clear source table and reset its status to available
    await Table.updateMany(
      {
        tenantId,
        $or: [
          { tableNumber: cleanSource },
          { tableNumber: `Table ${cleanSource}` }
        ]
      },
      {
        $set: {
          status: 'available',
          mergedInto: null,
          mergedAt: null,
          currentOrder: null
        },
        $pull: { mergedWith: { $exists: true } }
      }
    );

    // 3. Mark target table as occupied
    await Table.updateMany(
      {
        tenantId,
        $or: [
          { tableNumber: cleanTarget },
          { tableNumber: `Table ${cleanTarget}` }
        ]
      },
      {
        $set: {
          status: 'occupied',
          mergedInto: null,
          mergedAt: null
        }
      }
    );

    if (global.io) {
      global.io.to(tenantId.toString()).emit('tablesUpdated', {
        action: 'moved',
        sourceTable: cleanSource,
        targetTable: cleanTarget
      });
      global.io.to(tenantId.toString()).emit('ordersRefresh');
    }

    res.json({
      success: true,
      message: `Table ${cleanSource} successfully moved to Table ${cleanTarget}`,
      sourceTable: cleanSource,
      targetTable: cleanTarget
    });
  } catch (err) {
    console.error('Table move error:', err);
    res.status(500).json({ error: 'Failed to move table: ' + err.message });
  }
});

// POST /api/tables/demerge - Demerge a table from its primary table
router.post('/demerge', [auth, checkModuleAccess([MODULE_KEYS.TABLE_QR, MODULE_KEYS.FLOOR_LAYOUT])], async (req, res) => {
  try {
    const tenantId = req.user.tenantId || req.tenantId;
    const { primaryTable, tableToDemerge } = req.body;

    if (!tenantId) {
      return res.status(400).json({ error: 'Tenant ID is required' });
    }
    const cleanPrimary = String(primaryTable || '').replace(/^Table\s*/i, '').trim();
    const cleanDemerge = String(tableToDemerge || '').replace(/^Table\s*/i, '').trim();

    // 1. Remove from primary table's mergedWith
    if (cleanPrimary) {
      await Table.updateMany(
        {
          tenantId,
          $or: [
            { tableNumber: cleanPrimary },
            { tableNumber: `Table ${cleanPrimary}` }
          ]
        },
        { $pull: { mergedWith: cleanDemerge } }
      );
    }

    // 2. Reset the demerged table
    await Table.updateMany(
      {
        tenantId,
        $or: [
          { tableNumber: cleanDemerge },
          { tableNumber: `Table ${cleanDemerge}` }
        ]
      },
      {
        $set: {
          status: 'available',
          mergedInto: null,
          mergedAt: null
        }
      }
    );

    // 3. Restore any orders that originally belonged to tableToDemerge
    if (cleanDemerge) {
      await Order.updateMany(
        {
          tenantId,
          status: { $nin: ['completed', 'cancelled'] },
          originalTable: { $in: [cleanDemerge, `Table ${cleanDemerge}`] }
        },
        {
          $set: {
            tableNumber: cleanDemerge,
            mergedInto: null
          }
        }
      );

      // Check if there are active orders for cleanDemerge, if so, mark occupied
      const activeCount = await Order.countDocuments({
        tenantId,
        status: { $nin: ['completed', 'cancelled'] },
        $or: [
          { tableNumber: cleanDemerge },
          { tableNumber: `Table ${cleanDemerge}` }
        ]
      });

      if (activeCount > 0) {
        await Table.updateMany(
          {
            tenantId,
            $or: [
              { tableNumber: cleanDemerge },
              { tableNumber: `Table ${cleanDemerge}` }
            ]
          },
          { $set: { status: 'occupied' } }
        );
      }
    }

    if (global.io) {
      global.io.to(tenantId.toString()).emit('tablesUpdated', { action: 'demerged', primaryTable: cleanPrimary, demergedTable: cleanDemerge });
      global.io.to(tenantId.toString()).emit('ordersRefresh');
    }

    res.json({
      success: true,
      message: `Table ${cleanDemerge} demerged successfully`,
      demergedTable: cleanDemerge
    });
  } catch (err) {
    console.error('Table demerge error:', err);
    res.status(500).json({ error: 'Failed to demerge table: ' + err.message });
  }
});

module.exports = router;

