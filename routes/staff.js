const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const auth = require('../middleware/auth');
const checkRole = require('../middleware/checkRole');
const checkModuleAccess = require('../middleware/checkModuleAccess');
const { MODULE_KEYS } = require('../config/subscriptionPlans');

// Guard all Staff management routes with role & module access check
router.use([auth, checkRole(['admin', 'super_admin', 'manager'], 'access_staff'), checkModuleAccess(MODULE_KEYS.STAFF_MANAGEMENT)]);

/**
 * Helper to normalize role to valid User schema enum
 */
function normalizeStaffRole(rawRole) {
    if (!rawRole) return 'staff';
    const clean = String(rawRole).toLowerCase().trim();
    if (clean.includes('cashier')) return 'cashier';
    if (clean.includes('manager')) return 'manager';
    if (clean.includes('chef') || clean.includes('cook')) return 'chef';
    if (clean.includes('waiter') || clean.includes('captain') || clean.includes('server')) return 'waiter';
    if (clean.includes('kitchen')) return 'kitchen';
    if (clean === 'admin') return 'admin';
    if (clean === 'super_admin') return 'super_admin';
    const validRoles = ['super_admin', 'admin', 'manager', 'cashier', 'chef', 'waiter', 'staff', 'kitchen', 'custom'];
    if (validRoles.includes(clean)) return clean;
    return 'custom';
}

/**
 * Helper to normalize staff object for frontend
 */
function formatStaffOutput(staffDoc) {
    const obj = staffDoc.toObject ? staffDoc.toObject() : { ...staffDoc };
    delete obj.password;
    obj.fullName = obj.fullName || obj.name;
    obj.username = obj.username || obj.email;
    obj.role = obj.designation || obj.role;
    obj.isActive = obj.status === 'active' || obj.isActive === true;
    return obj;
}

/**
 * @route   GET /api/staff
 * @desc    Get all staff members for the current tenant
 * @access  Private (Tenant Admin / Manager)
 */
router.get('/', auth, async (req, res) => {
    try {
        const tenantId = req.user.tenantId;
        // Do not return admin or super_admin in staff members list
        const staffList = await User.find({
            tenantId,
            role: { $nin: ['admin', 'super_admin'] }
        })
            .select('-password')
            .lean()
            .sort({ createdAt: -1 });

        const formatted = staffList.map(formatStaffOutput);
        res.json({ success: true, staff: formatted });
    } catch (err) {
        console.error('Fetch staff error:', err);
        res.status(500).json({ success: false, error: 'Failed to fetch staff members' });
    }
});

/**
 * @route   POST /api/staff
 * @desc    Create a new staff member with role & custom permissions
 * @access  Private (Tenant Admin)
 */
router.post('/', auth, async (req, res) => {
    try {
        const tenantId = req.user.tenantId;
        const name = (req.body.fullName || req.body.name || '').trim();
        const email = (req.body.username || req.body.email || '').toLowerCase().trim();
        const password = req.body.password;
        const cleanPhone = String(req.body.phone || '').trim() || undefined;
        const rawRole = req.body.role || req.body.designation || 'cashier';
        const role = normalizeStaffRole(rawRole);
        const designation = String(rawRole).trim();

        const actorRole = String(req.user?.role || '').toLowerCase();
        if (!['admin', 'super_admin'].includes(actorRole) && (role === 'admin' || role === 'super_admin')) {
            return res.status(403).json({
                success: false,
                error: 'Only Admin can assign Admin or Super Admin role'
            });
        }
        const permissions = req.body.permissions || {};
        const status = req.body.status || (req.body.isActive === false ? 'inactive' : 'active');

        if (!name || !email || !password) {
            return res.status(400).json({
                success: false,
                error: 'Full name, email/username, and password are required'
            });
        }

        if (cleanPhone && !/^[0-9]{10}$/.test(cleanPhone)) {
            return res.status(400).json({
                success: false,
                error: 'Staff mobile number must be exactly 10 digits'
            });
        }

        if (cleanPhone) {
            const dupPhone = await User.findOne({ phone: cleanPhone }).lean();
            if (dupPhone) {
                return res.status(400).json({
                    success: false,
                    error: 'Mobile number is already in use'
                });
            }
        }

        const existing = await User.findOne({
            $or: [{ email }, { username: email }]
        }).lean();
        if (existing) {
            return res.status(400).json({
                success: false,
                error: 'A staff member or user with this email/username already exists'
            });
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        const newStaff = new User({
            tenantId,
            name,
            fullName: name,
            email,
            username: email,
            phone: cleanPhone,
            password: hashedPassword,
            role,
            designation,
            status,
            permissions
        });

        await newStaff.save();

        const staffData = formatStaffOutput(newStaff);

        res.status(201).json({
            success: true,
            message: `Staff member ${name} created successfully!`,
            staff: staffData
        });
    } catch (err) {
        console.error('Create staff error:', err);
        res.status(500).json({ success: false, error: 'Failed to create staff member: ' + err.message });
    }
});

/**
 * @route   PUT /api/staff/:id
 * @desc    Update staff member details, role, permissions, or status
 * @access  Private (Tenant Admin)
 */
router.put('/:id', auth, async (req, res) => {
    try {
        const tenantId = req.user.tenantId;
        const name = (req.body.fullName || req.body.name || '').trim();
        const email = (req.body.username || req.body.email || '').toLowerCase().trim();
        const phone = req.body.phone;
        const password = req.body.password;
        const role = req.body.role;
        const permissions = req.body.permissions;
        const status = req.body.status !== undefined
            ? req.body.status
            : (req.body.isActive !== undefined ? (req.body.isActive ? 'active' : 'inactive') : undefined);

        const staff = await User.findOne({ _id: req.params.id, tenantId });
        if (!staff) return res.status(404).json({ success: false, error: 'Staff member not found' });

        const actorRole = String(req.user?.role || '').toLowerCase();
        if (!['admin', 'super_admin'].includes(actorRole) && (staff.role === 'admin' || staff.role === 'super_admin')) {
            return res.status(403).json({ success: false, error: 'Only Admin can modify Admin accounts' });
        }

        if (name) {
            staff.name = name;
            staff.fullName = name;
        }
        if (email && email !== staff.email) {
            const dup = await User.findOne({
                $or: [{ email }, { username: email }],
                _id: { $ne: staff._id }
            }).lean();
            if (dup) return res.status(400).json({ success: false, error: 'Email/username is already in use' });
            staff.email = email;
            staff.username = email;
        }
        if (phone !== undefined) {
            const cleanPhone = String(phone || '').trim() || undefined;
            if (cleanPhone && !/^[0-9]{10}$/.test(cleanPhone)) {
                return res.status(400).json({ success: false, error: 'Staff mobile number must be exactly 10 digits' });
            }
            if (cleanPhone) {
                const dupPhone = await User.findOne({ phone: cleanPhone, _id: { $ne: staff._id } }).lean();
                if (dupPhone) {
                    return res.status(400).json({ success: false, error: 'Mobile number is already in use' });
                }
            }
            staff.phone = cleanPhone;
        }
        if (password) {
            const salt = await bcrypt.genSalt(10);
            staff.password = await bcrypt.hash(password, salt);
        }
        if (role) {
            const normalizedNextRole = normalizeStaffRole(role);
            if (!['admin', 'super_admin'].includes(actorRole) && (normalizedNextRole === 'admin' || normalizedNextRole === 'super_admin')) {
                return res.status(403).json({ success: false, error: 'Only Admin can assign Admin or Super Admin role' });
            }
            staff.role = normalizedNextRole;
            staff.designation = String(role).trim();
        }
        if (status) staff.status = status;
        if (permissions) staff.permissions = permissions;

        await staff.save();

        const staffData = formatStaffOutput(staff);

        res.json({
            success: true,
            message: 'Staff member updated successfully',
            staff: staffData
        });
    } catch (err) {
        console.error('Update staff error:', err);
        res.status(500).json({ success: false, error: 'Failed to update staff member' });
    }
});

/**
 * @route   DELETE /api/staff/:id
 * @desc    Delete a staff member
 * @access  Private (Tenant Admin)
 */
router.delete('/:id', auth, async (req, res) => {
    try {
        const tenantId = req.user.tenantId;
        const currentUserId = req.user.id || req.user._id?.toString();

        if (req.params.id === currentUserId) {
            return res.status(400).json({ success: false, error: 'You cannot delete your own account' });
        }

        const targetUser = await User.findOne({ _id: req.params.id, tenantId });
        if (!targetUser) return res.status(404).json({ success: false, error: 'Staff member not found' });

        if (targetUser.role === 'admin' || targetUser.role === 'super_admin') {
            return res.status(400).json({ success: false, error: 'Admin accounts cannot be deleted from staff management' });
        }

        await User.deleteOne({ _id: req.params.id });

        res.json({
            success: true,
            message: `Staff member ${targetUser.name || targetUser.fullName} removed successfully`
        });
    } catch (err) {
        console.error('Delete staff error:', err);
        res.status(500).json({ success: false, error: 'Failed to delete staff member' });
    }
});

module.exports = router;
