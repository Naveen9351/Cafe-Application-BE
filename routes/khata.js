const mongoose = require('mongoose');
const express = require('express');
const router = express.Router();
const KhataRecord = require('../models/KhataRecord');
const Supplier = require('../models/Supplier');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const Order = require('../models/Order');
const User = require('../models/User');
const auth = require('../middleware/auth');
const checkRole = require('../middleware/checkRole');
const checkModuleAccess = require('../middleware/checkModuleAccess');
const { MODULE_KEYS } = require('../config/subscriptionPlans');
const { roundCurrency } = require('../utils/unitConverter');

// Guard all Khata routes with module access check
router.use([auth, checkModuleAccess(MODULE_KEYS.KHATA_LEDGER)]);

const normalizePhone10 = (rawPhone) => {
    const digits = String(rawPhone || '').replace(/[^0-9]/g, '');
    if (!digits) return '';
    return digits.length >= 10 ? digits.slice(-10) : digits;
};

/**
 * Syncs linked Order when a Khata record receives a settlement payment
 */
const syncLinkedOrderOnKhataSettlement = async (record, receivedAmount) => {
    if (!record || receivedAmount <= 0) return;
    try {
        let order = null;
        if (record.orderId && mongoose.Types.ObjectId.isValid(record.orderId)) {
            order = await Order.findById(record.orderId);
        } else if (record.orderNumber) {
            const ordQuery = { orderNumber: record.orderNumber };
            if (record.tenantId) ordQuery.tenantId = record.tenantId;
            order = await Order.findOne(ordQuery);
        }
        if (!order) return;

        const discount = Math.max(0, Number(order.discountAmount) || 0);
        const grossTotal = Number(order.total) || Number(order.totalAmount) || 0;
        const netPayable = Math.max(0, grossTotal - discount);
        const currentPaid = Math.max(0, Number(order.settledAmount ?? order.paidAmount ?? 0));
        const nextPaid = netPayable > 0 ? Math.min(netPayable, currentPaid + receivedAmount) : (currentPaid + receivedAmount);

        order.paidAmount = nextPaid;
        order.settledAmount = nextPaid;

        if (record.borrowAmount <= 0 || (netPayable > 0 && nextPaid >= netPayable)) {
            order.paymentStatus = 'paid';
            if (Array.isArray(order.items)) {
                order.items.forEach(it => {
                    it.isPaid = true;
                    if (!it.paidAt) it.paidAt = new Date();
                });
            }
        } else if (nextPaid > 0) {
            order.paymentStatus = 'partial';
        }

        if (!order.paymentMethod) {
            order.paymentMethod = 'Khata / Borrow';
        }

        await order.save();
        if (global.io && order.tenantId) {
            global.io.to(order.tenantId.toString()).emit('orderUpdate', order);
            global.io.to(order.tenantId.toString()).emit('ordersRefresh');
        }
    } catch (syncErr) {
        console.error('Khata -> Order sync error:', syncErr.message);
    }
};

/**
 * Helper to ensure tenantId is resolved
 */
const getTenantId = async (req) => {
    let tenantId = req.user?.tenantId?._id || req.user?.tenantId || req.tenantId || req.body?.tenantId || req.query?.tenantId;
    if (!tenantId && req.user?.id) {
        try {
            const user = await User.findById(req.user.id);
            if (user && user.tenantId) {
                tenantId = user.tenantId;
            }
        } catch (e) {
            console.error('Error resolving tenantId:', e);
        }
    }
    return tenantId;
};

/**
 * @route   GET /api/khata
 * @desc    Get all khata (borrow) records for the authenticated tenant
 * @access  Private
 */
router.get('/', auth, async (req, res) => {
    try {
        const tenantId = await getTenantId(req);
        let query = {};
        if (tenantId) {
            query = {
                $or: [
                    { tenantId: tenantId },
                    { tenantId: String(tenantId) }
                ]
            };
        }
        const records = await KhataRecord.find(query).sort({ createdAt: -1 });

        const totalOutstanding = records
            .filter(r => r.status !== 'settled')
            .reduce((sum, r) => sum + (Number(r.borrowAmount) || 0), 0);

        const totalRecovered = records
            .reduce((sum, r) => sum + (Number(r.paidAmount) || 0), 0);

        const totalCredit = records
            .reduce((sum, r) => sum + (Number(r.totalBill) || (Number(r.borrowAmount || 0) + Number(r.paidAmount || 0))), 0);

        res.json({
            success: true,
            records,
            totalOutstanding,
            totalRecovered,
            totalCredit,
            count: records.length
        });
    } catch (err) {
        console.error('Fetch khata records error:', err);
        res.status(500).json({ success: false, error: 'Failed to fetch khata records' });
    }
});

/**
 * @route   POST /api/khata
 * @desc    Create a new borrow record (called from POS settlement or standalone)
 * @access  Private
 */
router.post('/', auth, async (req, res) => {
    try {
        const tenantId = await getTenantId(req);
        const { orderId, orderNumber, customerName, customerPhone, totalBill, paidAmount, borrowAmount, notes, items } = req.body;

        const effectiveCustomerName = (customerName && String(customerName).trim()) ? String(customerName).trim() : 'Walk-in Guest';
        const cleanPhone = normalizePhone10(customerPhone) || 'N/A';

        const parsedBill = Math.max(0, Number(totalBill) || (Number(paidAmount || 0) + Number(borrowAmount || 0)));
        const parsedPaid = Math.min(parsedBill, Math.max(0, Number(paidAmount) || 0));
        const parsedBorrow = Math.max(0, parsedBill - parsedPaid);

        const validCustomDate = req.body.date && !isNaN(new Date(req.body.date).getTime())
            ? new Date(req.body.date)
            : null;

        const settlementHistory = [];
        if (parsedPaid > 0) {
            settlementHistory.push({
                amount: parsedPaid,
                paymentMethod: (req.body.paidMethod || 'cash').toLowerCase(),
                settledAt: validCustomDate || new Date(),
                notes: 'Paid at purchase'
            });
        }

        const newRecord = new KhataRecord({
            tenantId,
            orderId: orderId || null,
            orderNumber: orderNumber || '',
            customerName: effectiveCustomerName,
            customerPhone: cleanPhone,
            totalBill: parsedBill,
            paidAmount: parsedPaid,
            borrowAmount: parsedBorrow,
            items: Array.isArray(items) ? items : [],
            notes: notes || '',
            status: parsedBorrow <= 0 ? 'settled' : (parsedPaid > 0 ? 'partially_settled' : 'pending'),
            settlementHistory,
            createdAt: validCustomDate || new Date()
        });

        await newRecord.save();
        res.status(201).json({
            success: true,
            message: `Khata record created for ${effectiveCustomerName} (₹${parsedBorrow} pending)`,
            record: newRecord
        });
    } catch (err) {
        console.error('Create khata record error:', err);
        res.status(500).json({ success: false, error: 'Failed to create khata record: ' + err.message });
    }
});

/**
 * @route   PUT /api/khata/:id/settle
 * @desc    Record a debt payment from customer to settle borrow
 * @access  Private
 */
router.put('/:id/settle', auth, async (req, res) => {
    try {
        const tenantId = await getTenantId(req);
        const { amountReceived, amount, paymentMethod, notes } = req.body;

        const filter = { _id: req.params.id };
        if (tenantId) filter.tenantId = tenantId;

        const record = await KhataRecord.findOne(filter);
        if (!record) {
            return res.status(404).json({ success: false, error: 'Khata record not found' });
        }

        const effectiveAmount = amountReceived !== undefined ? amountReceived : amount;
        const received = Math.min(record.borrowAmount, Math.max(0, Number(effectiveAmount) || record.borrowAmount));
        record.paidAmount = (record.paidAmount || 0) + received;
        record.borrowAmount = Math.max(0, (record.borrowAmount || 0) - received);

        if (record.borrowAmount <= 0) {
            record.borrowAmount = 0;
            record.status = 'settled';
        } else {
            record.status = 'partially_settled';
        }

        const cleanMethod = (paymentMethod || 'cash').toLowerCase();
        const validMethod = ['cash', 'upi', 'card'].includes(cleanMethod) ? cleanMethod : 'cash';

        record.settlementHistory.push({
            amount: received,
            paymentMethod: validMethod,
            settledAt: new Date(),
            settledBy: req.user.name || req.user.email || 'Staff',
            notes: notes || ''
        });

        record.updatedAt = new Date();
        await record.save();
        await syncLinkedOrderOnKhataSettlement(record, received);

        res.json({
            success: true,
            message: `Payment of ₹${received} recorded for ${record.customerName}. ${record.borrowAmount > 0 ? `Remaining: ₹${record.borrowAmount}` : 'Account fully settled!'}`,
            record
        });
    } catch (err) {
        console.error('Settle khata error:', err);
        res.status(500).json({ success: false, error: 'Failed to settle khata: ' + err.message });
    }
});

/**
 * @route   DELETE /api/khata/:id
 * @desc    Delete a khata record
 * @access  Private
 */
router.delete('/:id', auth, async (req, res) => {
    try {
        const tenantId = await getTenantId(req);
        const filter = { _id: req.params.id };
        if (tenantId) filter.tenantId = tenantId;

        const deleted = await KhataRecord.findOneAndDelete(filter);
        if (!deleted) return res.status(404).json({ success: false, error: 'Khata record not found' });

        res.json({ success: true, message: 'Khata record deleted' });
    } catch (err) {
        console.error('Delete khata error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * @route   GET /api/khata/customers
 * @desc    Get aggregated khata accounts by customer
 */
router.get('/customers', auth, async (req, res) => {
    try {
        const tenantId = await getTenantId(req);
        let match = {};
        if (tenantId) {
            try {
                const objId = new mongoose.Types.ObjectId(tenantId);
                match = { $or: [{ tenantId: objId }, { tenantId: String(tenantId) }] };
            } catch (e) {
                match = { tenantId };
            }
        }

        const records = await KhataRecord.find(match).sort({ createdAt: -1 });

        const customerMap = new Map();
        records.forEach(r => {
            const rawPhone = String(r.customerPhone || '').trim();
            const stdPhone = normalizePhone10(rawPhone);
            const key = (stdPhone && rawPhone !== 'N/A') ? stdPhone : `NAME_${String(r.customerName || 'Guest').toLowerCase().trim()}`;
            if (!customerMap.has(key)) {
                customerMap.set(key, {
                    customerName: r.customerName || 'Walk-in Guest',
                    customerPhone: (stdPhone && rawPhone !== 'N/A') ? stdPhone : (rawPhone || 'N/A'),
                    totalBill: 0,
                    paidAmount: 0,
                    outstandingBalance: 0,
                    recordsCount: 0,
                    lastTransactionDate: r.createdAt,
                    records: []
                });
            }
            const c = customerMap.get(key);
            c.totalBill += Number(r.totalBill) || 0;
            c.paidAmount += Number(r.paidAmount) || 0;
            if (r.status !== 'settled') {
                c.outstandingBalance += Number(r.borrowAmount) || 0;
            }
            c.recordsCount += 1;
            c.records.push(r);
        });

        const customers = Array.from(customerMap.values()).sort((a, b) => b.outstandingBalance - a.outstandingBalance);

        res.json({ success: true, customers });
    } catch (err) {
        console.error('Fetch khata customers error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * @route   POST /api/khata/customer-payment
 * @desc    Record a general payment towards a customer's total outstanding balance
 */
router.post('/customer-payment', auth, async (req, res) => {
    try {
        const tenantId = await getTenantId(req);
        const { customerPhone, customerName, amount, paymentMethod, notes } = req.body;

        const rawDigits = String(customerPhone || '').replace(/[^0-9]/g, '');
        const cleanPhone10 = normalizePhone10(customerPhone);
        const payAmount = Number(amount);

        if (isNaN(payAmount) || payAmount <= 0) {
            return res.status(400).json({ success: false, error: 'Valid payment amount is required' });
        }

        let match = {
            status: { $in: ['pending', 'partially_settled'] }
        };

        if (cleanPhone10 && customerPhone !== 'N/A') {
            if (cleanPhone10.length >= 10) {
                const escaped10 = cleanPhone10.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                match.customerPhone = { $regex: new RegExp(`${escaped10}$`) };
            } else {
                match.customerPhone = rawDigits || cleanPhone10;
            }
        } else if (customerName) {
            match.customerName = customerName;
        } else {
            return res.status(400).json({ success: false, error: 'Customer identifier is required' });
        }

        if (tenantId) {
            try {
                const objId = new mongoose.Types.ObjectId(tenantId);
                match.$or = [{ tenantId: objId }, { tenantId: String(tenantId) }];
            } catch (e) {
                match.tenantId = tenantId;
            }
        }

        // Find pending records sorted oldest first
        const pendingRecords = await KhataRecord.find(match).sort({ createdAt: 1 });

        if (pendingRecords.length === 0) {
            return res.status(400).json({ success: false, error: 'No pending khata dues found for this customer' });
        }

        let remainingPayment = payAmount;
        let recordsUpdated = 0;

        for (const record of pendingRecords) {
            if (remainingPayment <= 0) break;

            const applyAmount = Math.min(record.borrowAmount, remainingPayment);
            record.paidAmount = (record.paidAmount || 0) + applyAmount;
            record.borrowAmount = Math.max(0, record.borrowAmount - applyAmount);

            if (record.borrowAmount === 0) {
                record.status = 'settled';
            } else {
                record.status = 'partially_settled';
            }

            const cleanMethod = (paymentMethod || 'cash').toLowerCase();
            const validMethod = ['cash', 'upi', 'card'].includes(cleanMethod) ? cleanMethod : 'cash';

            record.settlementHistory.push({
                amount: applyAmount,
                paymentMethod: validMethod,
                settledAt: new Date(),
                settledBy: req.user?.name || req.user?.email || 'Staff',
                notes: notes || 'Bulk customer payment'
            });

            record.updatedAt = new Date();
            await record.save();
            await syncLinkedOrderOnKhataSettlement(record, applyAmount);
            remainingPayment -= applyAmount;
            recordsUpdated++;
        }

        res.json({
            success: true,
            message: `Recorded payment of ₹${payAmount - remainingPayment} across ${recordsUpdated} pending bill(s).`,
            amountPaid: payAmount - remainingPayment,
            excessAmount: remainingPayment
        });
    } catch (err) {
        console.error('Customer payment error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// =============================================================================
// TWO-WAY SMART KHATA (CUSTOMER RECEIVABLES VS SUPPLIER PAYABLES)
// =============================================================================

/**
 * @route   GET /api/khata/two-way-summary
 * @desc    Returns unified cashflow summary: You'll Get vs You'll Give vs Net Market Balance
 */
router.get('/two-way-summary', auth, async (req, res) => {
    try {
        const tenantId = await getTenantId(req);
        const query = tenantId
            ? { $or: [{ tenantId }, { tenantId: String(tenantId) }] }
            : {};

        const isAdminOrMgr = ['super_admin', 'admin', 'manager'].includes(String(req.user?.role || '').toLowerCase());

        const [customerRecords, suppliers] = await Promise.all([
            KhataRecord.find({ ...query, status: { $ne: 'settled' } }).select('customerPhone customerName borrowAmount').lean(),
            isAdminOrMgr ? Supplier.find({ tenantId }).select('currentBalance').lean() : Promise.resolve([])
        ]);

        const youWillGet = roundCurrency(customerRecords.reduce((s, r) => s + Math.max(0, Number(r.borrowAmount) || 0), 0));
        const uniqueCustomers = new Set(customerRecords.map(r => r.customerPhone !== 'N/A' ? r.customerPhone : r.customerName));

        const youWillGive = roundCurrency(suppliers.reduce((s, sup) => s + Math.max(0, Number(sup.currentBalance) || 0), 0));
        const supplierAdvance = roundCurrency(suppliers.reduce((s, sup) => s + (Number(sup.currentBalance) < 0 ? Math.abs(Number(sup.currentBalance)) : 0), 0));
        const suppliersWithDue = suppliers.filter(s => (Number(s.currentBalance) || 0) > 0).length;

        res.json({
            success: true,
            youWillGet,
            customerCount: uniqueCustomers.size,
            youWillGive: isAdminOrMgr ? youWillGive : 0,
            supplierAdvance: isAdminOrMgr ? supplierAdvance : 0,
            supplierCount: isAdminOrMgr ? suppliersWithDue : 0,
            netMarketBalance: isAdminOrMgr ? roundCurrency(youWillGet - youWillGive) : youWillGet,
            canViewSuppliers: isAdminOrMgr
        });
    } catch (err) {
        console.error('Two-way summary error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * @route   GET /api/khata/suppliers
 * @desc    List all raw material suppliers & their balances (Admin/Manager only)
 */
router.get('/suppliers', auth, checkRole(['admin', 'manager']), async (req, res) => {
    try {
        const tenantId = await getTenantId(req);
        const suppliers = await Supplier.find({ tenantId }).sort({ currentBalance: -1, name: 1 }).lean();
        res.json({ success: true, suppliers });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * @route   POST /api/khata/suppliers
 * @desc    Create a new raw material supplier
 */
router.post('/suppliers', auth, checkRole(['admin', 'manager']), async (req, res) => {
    try {
        const tenantId = await getTenantId(req);
        const { name, phone, category, gstin, address, openingBalance = 0 } = req.body;
        if (!name || !phone) {
            return res.status(400).json({ success: false, error: 'Supplier name and phone are required' });
        }
        const supplier = await Supplier.create({
            tenantId,
            name: String(name).trim(),
            phone: String(phone).trim(),
            category: category || 'General Supplies',
            gstin: gstin || '',
            address: address || '',
            currentBalance: Number(openingBalance) || 0
        });
        res.status(201).json({ success: true, supplier });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * @route   PUT /api/khata/suppliers/:id
 * @desc    Update supplier profile details (name, phone, category, gstin, address)
 */
router.put('/suppliers/:id', auth, checkRole(['admin', 'manager']), async (req, res) => {
    try {
        const tenantId = await getTenantId(req);
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, error: 'Invalid supplier ID' });
        }
        const { name, phone, category, gstin, address } = req.body;
        if (!name || !String(name).trim() || !phone || !String(phone).trim()) {
            return res.status(400).json({ success: false, error: 'Supplier name and phone are required' });
        }
        const supplier = await Supplier.findOneAndUpdate(
            { _id: req.params.id, tenantId },
            {
                $set: {
                    name: String(name).trim(),
                    phone: String(phone).trim(),
                    category: category ? String(category).trim() : 'General Supplies',
                    gstin: gstin !== undefined ? String(gstin).trim() : '',
                    address: address !== undefined ? String(address).trim() : ''
                }
            },
            { new: true }
        );
        if (!supplier) return res.status(404).json({ success: false, error: 'Supplier not found' });
        res.json({ success: true, supplier });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * @route   GET /api/khata/suppliers/:id/bills
 * @desc    List purchase invoices & payment settlements for a supplier
 */
router.get('/suppliers/:id/bills', auth, checkRole(['admin', 'manager']), async (req, res) => {
    try {
        const tenantId = await getTenantId(req);
        const [supplier, bills] = await Promise.all([
            Supplier.findOne({ _id: req.params.id, tenantId }).lean(),
            PurchaseInvoice.find({ tenantId, supplierId: req.params.id }).sort({ createdAt: -1 }).lean()
        ]);
        if (!supplier) return res.status(404).json({ success: false, error: 'Supplier not found' });
        res.json({ success: true, supplier, bills });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * @route   POST /api/khata/suppliers/:id/settle
 * @desc    Record a payment made to a supplier, reducing currentBalance & generating WhatsApp slip text
 */
router.post('/suppliers/:id/settle', auth, checkRole(['admin', 'manager']), async (req, res) => {
    try {
        const tenantId = await getTenantId(req);
        const { amount, paymentMode = 'UPI', referenceNo = '', notes = '' } = req.body;
        const payAmount = Number(amount);
        if (!payAmount || payAmount <= 0) {
            return res.status(400).json({ success: false, error: 'Valid payment amount is required' });
        }

        const supplier = await Supplier.findOne({ _id: req.params.id, tenantId });
        if (!supplier) return res.status(404).json({ success: false, error: 'Supplier not found' });

        const prevBalance = Number(supplier.currentBalance) || 0;
        supplier.currentBalance = roundCurrency(prevBalance - payAmount);
        supplier.totalPaid = roundCurrency((supplier.totalPaid || 0) + payAmount);
        supplier.settlementHistory.push({
            amount: payAmount,
            paymentMode: ['Cash', 'UPI', 'Bank_Transfer', 'Cheque'].includes(paymentMode) ? paymentMode : 'UPI',
            paidAt: new Date(),
            referenceNo,
            notes,
            recordedBy: req.user?.name || req.user?.email || 'Admin'
        });
        await supplier.save();

        const whatsappSlipText = `Payment Confirmation Slip\nSupplier: ${supplier.name}\nPaid Amount: ₹${payAmount.toLocaleString('en-IN')} (${paymentMode})${referenceNo ? `\nRef/UTR: ${referenceNo}` : ''}\nPrevious Balance: ₹${prevBalance.toLocaleString('en-IN')}\nRemaining Balance: ₹${supplier.currentBalance.toLocaleString('en-IN')}\nThank you!`;

        res.json({
            success: true,
            supplier,
            whatsappSlipText
        });
    } catch (err) {
        console.error('Supplier settle error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;
