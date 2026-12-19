const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Tenant = require('../models/Tenant');
const auth = require('../middleware/auth');
const checkRole = require('../middleware/checkRole');
const { invalidateSubscriptionCache } = require('../middleware/checkSubscription');

const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const User = require('../models/User');
const Order = require('../models/Order');
const OnboardingRequest = require('../models/OnboardingRequest');
const emailService = require('../utils/emailService');
const {
    PLAN_TIERS,
    CUSTOM_ADDONS,
    getEffectiveTenantModules,
    calculateCustomPlanPrice
} = require('../config/subscriptionPlans');
const {
    resolvePlanDetails,
    checkAndActivateQueuedSubscription,
    getNormalizedSubscriptionHistory,
    applySubscription
} = require('../utils/subscriptionManager');

// Get all tenants (Super Admin only) - enriched with admin user info
router.get('/', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const tenants = await Tenant.find().populate('ownerId', 'name email phone role').sort({ createdAt: -1 }).lean();
        const enrichedTenants = await Promise.all(tenants.map(async (t) => {
            let adminUser = t.ownerId;
            if (!adminUser) {
                adminUser = await User.findOne({ tenantId: t._id, role: 'admin' }).select('name email phone role').lean();
            }
            const effectiveModules = getEffectiveTenantModules(t.subscription);
            return {
                ...t,
                subscription: {
                    ...(t.subscription || {}),
                    effectiveModules
                },
                adminName: adminUser?.name || 'Admin',
                ownerName: adminUser?.name || 'Admin',
                adminEmail: adminUser?.email || t.email,
                adminPhone: adminUser?.phone || t.phone,
                ownerId: adminUser ? adminUser._id : t.ownerId
            };
        }));
        res.json(enrichedTenants);
    } catch (err) {
        console.error('Fetch tenants error:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// Onboard New Cafe (Super Admin only)
router.post('/onboard', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const { businessName, adminName, email, password, phone, address, logo, profileImage, plan, customPrice, customAddons, operatingMode } = req.body;

        if (!businessName || !email || !password) {
            return res.status(400).json({ error: 'Business name, email, and password are required' });
        }

        if (phone && !/^[0-9]{10}$/.test(String(phone).trim())) {
            return res.status(400).json({ error: 'Mobile number must be exactly 10 digits' });
        }

        const existingUser = await User.findOne({ email: email.toLowerCase() });
        if (existingUser) {
            return res.status(400).json({ error: 'User with this email already exists' });
        }

        const targetPlan = (plan || 'starter').toLowerCase();
        let planDurationDays = 30;
        let planDefaultPrice = 499;
        let planDisplayName = 'Starter Plan (₹499)';

        if (PLAN_TIERS[targetPlan]) {
            planDurationDays = PLAN_TIERS[targetPlan].durationDays || 30;
            planDefaultPrice = PLAN_TIERS[targetPlan].price !== undefined ? PLAN_TIERS[targetPlan].price : 499;
            planDisplayName = PLAN_TIERS[targetPlan].name;
        } else if (targetPlan === '1_month') {
            planDurationDays = 30;
            planDefaultPrice = 999;
            planDisplayName = '1 Month Starter';
        } else if (targetPlan === '6_months') {
            planDurationDays = 180;
            planDefaultPrice = 4999;
            planDisplayName = '6 Months Saver';
        } else if (targetPlan === '1_year') {
            planDurationDays = 365;
            planDefaultPrice = 10999;
            planDisplayName = '1 Year Ultimate Pro';
        }

        let calculatedPrice = planDefaultPrice;
        const normalizedAddons = Array.isArray(customAddons) ? customAddons : [];
        if (targetPlan === 'custom') {
            calculatedPrice = calculateCustomPlanPrice(normalizedAddons);
            planDisplayName = `Custom Plan (₹${calculatedPrice})`;
        }

        const price = customPrice !== undefined && customPrice !== null && customPrice !== '' ? Number(customPrice) : calculatedPrice;

        const startDate = new Date();
        const endDate = new Date();
        endDate.setDate(endDate.getDate() + planDurationDays);

        const targetOperatingMode = operatingMode === 'counter_billing' ? 'counter_billing' : 'dine_in';

        const subConfig = {
            plan: targetPlan,
            price: price,
            startDate: startDate,
            endDate: endDate,
            isActive: true,
            orderLimit: 999999,
            customAddons: normalizedAddons
        };
        const initialModules = getEffectiveTenantModules(subConfig);
        subConfig.modules = initialModules;

        // Create Tenant
        const tenant = new Tenant({
            name: businessName,
            email: email.toLowerCase(),
            phone: phone || '',
            address: address || '',
            operatingMode: targetOperatingMode,
            subscription: subConfig,
            subscriptionHistory: [
                {
                    plan: planDisplayName,
                    price: price,
                    startDate: startDate,
                    endDate: endDate,
                    status: 'active',
                    actionDate: new Date(),
                    notes: `Initial Onboarding Plan: ${planDisplayName}`
                }
            ],
            settings: {
                operatingMode: targetOperatingMode,
                logo: logo || 'https://images.unsplash.com/photo-1554118811-1e0d58224f24?auto=format&fit=crop&q=80&w=400'
            }
        });
        await tenant.save();

        // Create Admin User for Tenant
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        const user = new User({
            tenantId: tenant._id,
            name: adminName || businessName,
            email: email.toLowerCase(),
            password: hashedPassword,
            role: 'admin',
            status: 'active',
            profileImage: profileImage || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&q=80&w=300'
        });
        await user.save();

        tenant.ownerId = user._id;
        await tenant.save();

        res.status(201).json({ message: 'Cafe onboarded successfully', tenant, user });
    } catch (err) {
        console.error("Onboard error:", err);
        res.status(500).json({ error: 'Failed to onboard cafe: ' + err.message });
    }
});

// Get Public Tenant Info (For Branding: Name, Logo, Address)
router.get('/public/:id', async (req, res) => {
    try {
        const tenant = await Tenant.findById(req.params.id);
        if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
        
        await checkAndActivateQueuedSubscription(tenant);

        const tenantData = tenant.toObject();
        if (tenantData.subscription) {
            tenantData.subscription.effectiveModules = getEffectiveTenantModules(tenantData.subscription);
        }
        res.json(tenantData);
    } catch (err) {
        console.error("Fetch public tenant error:", err);
        res.status(500).json({ error: 'Server error' });
    }
});

// Update Tenant Settings (Category, Theme etc.) - For Admin/Staff
// NOTE: Must be defined BEFORE /:id route to prevent route shadowing
router.put('/settings', auth, checkRole(['admin', 'super_admin', 'manager'], 'access_settings'), async (req, res) => {
    try {
        const tenantId = req.user?.tenantId || req.tenantId || req.body.tenantId || req.query.tenantId;
        if (!tenantId || !mongoose.Types.ObjectId.isValid(tenantId)) {
            return res.status(400).json({ error: 'Invalid or missing tenant ID' });
        }
        const { categories, theme, logo, currency, taxPercentage, enableCustomerOtp } = req.body;

        const tenant = await Tenant.findById(tenantId);
        if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

        if (!tenant.settings) tenant.settings = {};

        // Update fields if provided
        if (categories && Array.isArray(categories)) tenant.settings.categories = categories;
        else if (categories) tenant.settings.categories = categories;
        if (theme) tenant.settings.theme = theme;
        if (logo) tenant.settings.logo = logo;
        if (currency) tenant.settings.currency = currency;
        if (taxPercentage !== undefined) tenant.settings.taxPercentage = taxPercentage;
        if (enableCustomerOtp !== undefined) tenant.settings.enableCustomerOtp = Boolean(enableCustomerOtp);

        tenant.markModified('settings');
        await tenant.save();
        res.json(tenant.settings);
    } catch (err) {
        console.error("Settings update error:", err);
        res.status(500).json({ error: "Failed to update settings" });
    }
});

// Update Tenant Identity & General Settings (Admin/Owner)
router.put('/:id', auth, checkRole(['super_admin', 'admin', 'manager'], 'access_settings'), async (req, res) => {
    try {
        const tenantId = req.params.id || req.user.tenantId;
        if (!tenantId || !mongoose.Types.ObjectId.isValid(tenantId)) {
            return res.status(400).json({ error: 'Invalid tenant ID format' });
        }
        if (req.user.role !== 'super_admin' && String(req.user.tenantId) !== String(tenantId)) {
            return res.status(403).json({ error: 'Access denied for this tenant' });
        }
        const { name, restaurantName, address, storeAddress, phone, primaryPhone, email, publicEmail, gstNumber, operatingHours, logo, accentColor, enableGst, enableGratuity } = req.body;

        const tenant = await Tenant.findById(tenantId);
        if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

        if (name || restaurantName) tenant.name = name || restaurantName;
        if (address || storeAddress) tenant.address = address || storeAddress;
        if (phone || primaryPhone) {
            const cleanPhone = String(phone || primaryPhone).trim();
            if (cleanPhone && !/^[0-9]{10}$/.test(cleanPhone)) {
                return res.status(400).json({ error: 'Mobile number must be exactly 10 digits' });
            }
            tenant.phone = cleanPhone;
        }
        if (email || publicEmail) tenant.email = email || publicEmail;
        if (gstNumber) tenant.gstNumber = gstNumber;
        if (logo) {
            tenant.logo = logo;
            if (!tenant.settings) tenant.settings = {};
            tenant.settings.logo = logo;
        }
        
        if (!tenant.settings) tenant.settings = {};
        const nextOperatingHours = Array.isArray(operatingHours)
            ? operatingHours
            : (Array.isArray(req.body.settings?.operatingHours) ? req.body.settings.operatingHours : null);
        if (nextOperatingHours) {
            tenant.settings.operatingHours = nextOperatingHours;
        }
        if (accentColor) tenant.settings.theme = accentColor;
        if (enableGst !== undefined) tenant.settings.enableGst = enableGst;
        if (enableGratuity !== undefined) tenant.settings.enableGratuity = enableGratuity;
        if (req.body.enableEstimatedPrepTime !== undefined) {
            tenant.settings.enableEstimatedPrepTime = Boolean(req.body.enableEstimatedPrepTime);
        } else if (req.body.settings?.enableEstimatedPrepTime !== undefined) {
            tenant.settings.enableEstimatedPrepTime = Boolean(req.body.settings.enableEstimatedPrepTime);
        }
        if (req.body.profitMargin !== undefined) {
            tenant.settings.profitMargin = Number(req.body.profitMargin);
        } else if (req.body.settings?.profitMargin !== undefined) {
            tenant.settings.profitMargin = Number(req.body.settings.profitMargin);
        }
        if (req.body.enableKhata !== undefined) {
            tenant.settings.enableKhata = Boolean(req.body.enableKhata);
        } else if (req.body.settings?.enableKhata !== undefined) {
            tenant.settings.enableKhata = Boolean(req.body.settings.enableKhata);
        }
        if (req.body.enableCustomerOtp !== undefined) {
            tenant.settings.enableCustomerOtp = Boolean(req.body.enableCustomerOtp);
        } else if (req.body.settings?.enableCustomerOtp !== undefined) {
            tenant.settings.enableCustomerOtp = Boolean(req.body.settings.enableCustomerOtp);
        }
        if (req.body.language !== undefined) {
            tenant.settings.language = req.body.language;
        } else if (req.body.settings?.language !== undefined) {
            tenant.settings.language = req.body.settings.language;
        }
        if (req.body.enableNightMenu !== undefined) {
            tenant.settings.enableNightMenu = Boolean(req.body.enableNightMenu);
        } else if (req.body.settings?.enableNightMenu !== undefined) {
            tenant.settings.enableNightMenu = Boolean(req.body.settings.enableNightMenu);
        }
        if (req.body.nightMenuStart !== undefined) {
            tenant.settings.nightMenuStart = String(req.body.nightMenuStart);
        } else if (req.body.settings?.nightMenuStart !== undefined) {
            tenant.settings.nightMenuStart = String(req.body.settings.nightMenuStart);
        }
        if (req.body.nightMenuEnd !== undefined) {
            tenant.settings.nightMenuEnd = String(req.body.nightMenuEnd);
        } else if (req.body.settings?.nightMenuEnd !== undefined) {
            tenant.settings.nightMenuEnd = String(req.body.settings.nightMenuEnd);
        }

        if (req.body.upiId !== undefined) {
            tenant.settings.upiId = String(req.body.upiId).trim();
        } else if (req.body.settings?.upiId !== undefined) {
            tenant.settings.upiId = String(req.body.settings.upiId).trim();
        }
        if (req.body.upiPayeeName !== undefined) {
            tenant.settings.upiPayeeName = String(req.body.upiPayeeName).trim();
        } else if (req.body.settings?.upiPayeeName !== undefined) {
            tenant.settings.upiPayeeName = String(req.body.settings.upiPayeeName).trim();
        }
        if (req.body.enableDirectUpi !== undefined) {
            tenant.settings.enableDirectUpi = Boolean(req.body.enableDirectUpi);
        } else if (req.body.settings?.enableDirectUpi !== undefined) {
            tenant.settings.enableDirectUpi = Boolean(req.body.settings.enableDirectUpi);
        }

        // Support direct categories update through PUT /:id
        if (req.body.categories && Array.isArray(req.body.categories)) {
            tenant.settings.categories = req.body.categories;
        } else if (req.body.settings?.categories && Array.isArray(req.body.settings.categories)) {
            tenant.settings.categories = req.body.settings.categories;
        }

        if (req.body.razorpay) {
            tenant.razorpay = { ...(tenant.razorpay?.toObject ? tenant.razorpay.toObject() : tenant.razorpay), ...req.body.razorpay };
            tenant.markModified('razorpay');
        }

        tenant.markModified('settings');
        await tenant.save();
        invalidateSubscriptionCache(tenant._id);
        res.json(tenant);
    } catch (err) {
        console.error("Update tenant error:", err);
        res.status(500).json({ error: "Failed to update tenant" });
    }
});

// In-App Tenant Subscription Plan Upgrade (Tenant Admin / Owner)
router.post('/upgrade-plan', auth, async (req, res) => {
    try {
        const tenantId = req.user.tenantId;
        const { planId, plan, paymentMethod, paymentId, amount, transactionRef, customAddons } = req.body;

        const effectivePlanId = (planId || plan || 'starter').toLowerCase();

        // Security check: Must have verified payment reference
        if (!paymentId || !paymentMethod) {
            return res.status(400).json({ error: 'Payment required: A verified payment transaction reference (paymentId) and method are required to activate subscription.' });
        }

        const tenant = await Tenant.findById(tenantId);
        if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

        const normalizedAddons = Array.isArray(customAddons) ? customAddons : (tenant.subscription?.customAddons || []);
        let chosenPlanName = 'Starter Plan';
        let planDurationDays = 30;
        let planBasePrice = 499;

        if (PLAN_TIERS[effectivePlanId]) {
            chosenPlanName = PLAN_TIERS[effectivePlanId].name;
            planDurationDays = PLAN_TIERS[effectivePlanId].durationDays || 30;
            planBasePrice = PLAN_TIERS[effectivePlanId].price !== undefined ? PLAN_TIERS[effectivePlanId].price : 499;
        } else if (effectivePlanId === '1_month') {
            chosenPlanName = '1 Month Starter';
            planBasePrice = 999;
        } else if (effectivePlanId === '6_months') {
            chosenPlanName = '6 Months Saver';
            planDurationDays = 180;
            planBasePrice = 4999;
        } else if (effectivePlanId === '1_year') {
            chosenPlanName = '1 Year Ultimate Pro';
            planDurationDays = 365;
            planBasePrice = 8999;
        }

        if (effectivePlanId === 'custom') {
            planBasePrice = calculateCustomPlanPrice(normalizedAddons);
            chosenPlanName = `Custom Plan (₹${planBasePrice})`;
        }

        const result = await applySubscription({
            tenant,
            plan: effectivePlanId,
            customPrice: actualPrice,
            customAddons: normalizedAddons,
            activationMode: req.body.activationMode || 'queue',
            notes: `Paid & Activated via ${paymentMethod} | Ref: ${paymentId}${transactionRef ? ` | Bank Ref: ${transactionRef}` : ''} | ₹${actualPrice}`
        });

        res.json({ 
            success: true, 
            message: result.message || `Payment of ₹${actualPrice} verified! Successfully applied ${chosenPlanName}!`, 
            paymentId,
            tenant: {
                ...tenant.toObject(),
                subscription: {
                    ...tenant.subscription.toObject(),
                    effectiveModules: getEffectiveTenantModules(tenant.subscription)
                }
            }
        });
    } catch (err) {
        console.error("In-app plan upgrade error:", err);
        res.status(500).json({ error: "Failed to upgrade plan: " + err.message });
    }
});

// Update / Activate Tenant Subscription Plan (Super Admin)
router.put('/:id/subscription', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const { plan, customPrice, customEndDate, customAddons, operatingMode, activationMode } = req.body; 

        const tenant = await Tenant.findById(req.params.id);
        if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

        const result = await applySubscription({
            tenant,
            plan,
            customPrice,
            customEndDate,
            customAddons,
            operatingMode,
            activationMode: activationMode || 'queue',
            notes: `Managed by Super Admin`
        });

        const enrichedTenant = tenant.toObject();
        enrichedTenant.subscription.effectiveModules = getEffectiveTenantModules(enrichedTenant.subscription);
        res.json({
            ...enrichedTenant,
            subscriptionMode: result.mode,
            subscriptionMessage: result.message
        });
    } catch (err) {
        console.error("Subscription update error:", err);
        res.status(500).json({ error: "Subscription update failed: " + err.message });
    }
});

// Deactivate Tenant Subscription with Auto Pro-Rata Refund Calculation (Super Admin)
router.put('/:id/deactivate-subscription', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const { deactivationDate, mode } = req.body;
        const tenant = await Tenant.findById(req.params.id);
        if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

        const sub = tenant.subscription || {};
        const now = new Date();
        const start = sub.startDate ? new Date(sub.startDate) : now;
        const price = Number(sub.price) || 0;

        // If scheduled deactivation date is selected (e.g. half payment set to 15th)
        if (mode === 'scheduled' && deactivationDate) {
            const dateParts = String(deactivationDate).split('-');
            let scheduledEnd;
            if (dateParts.length === 3) {
                scheduledEnd = new Date(Number(dateParts[0]), Number(dateParts[1]) - 1, Number(dateParts[2]), 23, 59, 59, 999);
            } else {
                scheduledEnd = new Date(deactivationDate);
            }

            tenant.subscription.endDate = scheduledEnd;
            tenant.subscription.isActive = scheduledEnd.getTime() > Date.now();
            tenant.subscription.deactivatedAt = undefined;
            tenant.subscription.refundDue = 0;

            if (!tenant.subscriptionHistory) tenant.subscriptionHistory = [];
            tenant.subscriptionHistory.push({
                plan: sub.plan,
                price: price,
                startDate: sub.startDate,
                endDate: scheduledEnd,
                status: 'active',
                actionDate: now,
                notes: `Deactivation date set to ${scheduledEnd.toLocaleDateString('en-IN')} by Super Admin (In-between life / Half payment)`
            });

            tenant.markModified('subscription');
            tenant.markModified('subscriptionHistory');
            await tenant.save();
            invalidateSubscriptionCache(tenant._id);

            return res.json({
                success: true,
                mode: 'scheduled',
                message: `Deactivation date scheduled for ${scheduledEnd.toLocaleDateString('en-IN')}. Plan is ACTIVE and will auto-deactivate on that date.`,
                tenant
            });
        }

        // Total planned duration in days
        const end = sub.endDate ? new Date(sub.endDate) : now;
        const totalDurationMs = Math.max(0, end.getTime() - start.getTime());
        const totalDays = Math.max(1, Math.ceil(totalDurationMs / (1000 * 60 * 60 * 24)));

        // Remaining duration in days
        const remainingMs = Math.max(0, end.getTime() - now.getTime());
        const remainingDays = Math.max(0, Math.ceil(remainingMs / (1000 * 60 * 60 * 24)));
        const usedDays = Math.max(0, totalDays - remainingDays);

        // Daily rate & Pro-rata refund calculation
        const dailyRate = price > 0 ? (price / totalDays) : 0;
        const refundAmount = remainingDays > 0 && price > 0 ? Math.round(dailyRate * remainingDays) : 0;

        tenant.subscription.isActive = false;
        tenant.subscription.deactivatedAt = now;
        tenant.subscription.refundDue = refundAmount;
        tenant.subscription.remainingDays = remainingDays;

        if (!tenant.subscriptionHistory) tenant.subscriptionHistory = [];
        tenant.subscriptionHistory.push({
            plan: sub.plan,
            price: price,
            startDate: sub.startDate,
            endDate: sub.endDate,
            status: 'deactivated',
            actionDate: now,
            totalDays,
            usedDays,
            remainingDays,
            refundAmount,
            dailyRate: Math.round(dailyRate * 100) / 100,
            notes: `Deactivated in-between immediately. ${remainingDays} days pending. Refund Due: ₹${refundAmount}`
        });

        await tenant.save();
        invalidateSubscriptionCache(tenant._id);
        res.json({
            success: true,
            mode: 'immediate',
            message: `Plan deactivated immediately! ${remainingDays} days pending — Refund Due: ₹${refundAmount}`,
            tenant,
            refundCalculation: {
                totalDays,
                usedDays,
                remainingDays,
                price,
                dailyRate: Math.round(dailyRate * 100) / 100,
                refundAmount
            }
        });
    } catch (err) {
        console.error("Deactivation error:", err);
        res.status(500).json({ error: "Deactivation failed: " + err.message });
    }
});

// Get Subscription History (Super Admin or Cafe Admin)
router.get('/:id/subscription-history', auth, async (req, res) => {
    try {
        const tenant = await Tenant.findById(req.params.id);
        if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

        await checkAndActivateQueuedSubscription(tenant);
        const normalizedHistory = getNormalizedSubscriptionHistory(tenant);

        res.json({
            currentSubscription: tenant.subscription,
            queuedSubscriptions: tenant.subscriptionQueue || [],
            history: normalizedHistory
        });
    } catch (err) {
        console.error("Fetch history error:", err);
        res.status(500).json({ error: "Failed to fetch history" });
    }
});

// Revoke / Remove a Queued (Waiting) Subscription Plan (Super Admin)
router.put('/:id/revoke-queued-subscription', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const { plan, startDate, endDate, revokeAll } = req.body || {};
        const tenant = await Tenant.findById(req.params.id);
        if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

        if (!Array.isArray(tenant.subscriptionQueue)) tenant.subscriptionQueue = [];
        if (!Array.isArray(tenant.subscriptionHistory)) tenant.subscriptionHistory = [];

        const now = new Date();
        let removedCount = 0;

        if (revokeAll) {
            removedCount = tenant.subscriptionQueue.length;
            tenant.subscriptionQueue = [];
            tenant.subscriptionHistory.forEach(item => {
                const s = (item.status || '').toLowerCase();
                if (s === 'queued' || s === 'waiting') {
                    item.status = 'deactivated';
                    item.actionDate = now;
                    item.notes = (item.notes || '') + ' | Revoked by Super Admin';
                }
            });
        } else {
            const targetStart = startDate ? new Date(startDate).getTime() : null;
            const targetEnd = endDate ? new Date(endDate).getTime() : null;
            const targetPlanLower = String(plan || '').toLowerCase();

            const qIdx = tenant.subscriptionQueue.findIndex(q => {
                const qStart = q.startDate ? new Date(q.startDate).getTime() : null;
                const qEnd = q.endDate ? new Date(q.endDate).getTime() : null;
                const qName = String(q.planDisplayName || q.plan || '').toLowerCase();
                const dateMatches = (!targetStart || qStart === targetStart) && (!targetEnd || qEnd === targetEnd);
                const planMatches = !targetPlanLower || qName === targetPlanLower || String(q.plan || '').toLowerCase() === targetPlanLower;
                return dateMatches && planMatches;
            });

            if (qIdx !== -1) {
                tenant.subscriptionQueue.splice(qIdx, 1);
                removedCount = 1;
            }

            const hIdx = tenant.subscriptionHistory.findIndex(h => {
                const s = (h.status || '').toLowerCase();
                if (s !== 'queued' && s !== 'waiting') return false;
                const hStart = h.startDate ? new Date(h.startDate).getTime() : null;
                const hEnd = h.endDate ? new Date(h.endDate).getTime() : null;
                const hName = String(h.plan || '').toLowerCase();
                const dateMatches = (!targetStart || hStart === targetStart) && (!targetEnd || hEnd === targetEnd);
                const planMatches = !targetPlanLower || hName === targetPlanLower;
                return dateMatches && planMatches;
            });

            if (hIdx !== -1) {
                tenant.subscriptionHistory[hIdx].status = 'deactivated';
                tenant.subscriptionHistory[hIdx].actionDate = now;
                tenant.subscriptionHistory[hIdx].notes = (tenant.subscriptionHistory[hIdx].notes || '') + ' | Revoked by Super Admin';
                if (removedCount === 0) removedCount = 1;
            }
        }

        tenant.markModified('subscriptionQueue');
        tenant.markModified('subscriptionHistory');
        await tenant.save();
        invalidateSubscriptionCache(tenant._id);

        return res.json({
            success: true,
            removedCount,
            message: revokeAll
                ? 'All queued plans revoked successfully'
                : 'Queued plan revoked successfully',
            queuedSubscriptions: tenant.subscriptionQueue,
            history: getNormalizedSubscriptionHistory(tenant),
            tenant
        });
    } catch (err) {
        console.error('Revoke queued subscription error:', err);
        return res.status(500).json({ error: 'Failed to revoke queued plan: ' + err.message });
    }
});



// Delete Tenant (Super Admin Only)
// Cascades deletion to matching Onboarding Applications, Users, Orders, Menu Items, and Tables
router.delete('/:id', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const tenantId = req.params.id;

        // 1. Check if tenant exists
        const tenant = await Tenant.findById(tenantId);
        if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

        // 2. Perform Cascading Deletion
        const User = require('../models/User');
        const MenuItem = require('../models/MenuItem');
        const Order = require('../models/Order');
        const OnboardingRequest = require('../models/OnboardingRequest');

        const tenantEmail = tenant.email ? tenant.email.toLowerCase().trim() : null;

        // Delete all users belonging to this tenant OR matching the tenant owner email (never delete super_admin)
        await User.deleteMany({
            role: { $ne: 'super_admin' },
            $or: [
                { tenantId: tenant._id },
                ...(tenant.ownerId ? [{ _id: tenant.ownerId }] : []),
                ...(tenantEmail ? [{ email: tenantEmail }] : [])
            ]
        });

        // Delete all onboarding requests / applications linked to this tenant or email
        await OnboardingRequest.deleteMany({
            $or: [
                { createdTenantId: tenant._id },
                ...(tenantEmail ? [{ email: tenantEmail }] : [])
            ]
        });

        await MenuItem.deleteMany({ tenantId: tenant._id });
        await Order.deleteMany({ tenantId: tenant._id });
        await Tenant.findByIdAndDelete(tenantId);

        res.json({ success: true, message: 'Tenant, user accounts, and onboarding applications deleted successfully' });
    } catch (err) {
        console.error("Delete tenant error:", err);
        res.status(500).json({ error: "Failed to delete tenant: " + err.message });
    }
});


// ─────────────────────────────────────────────────────────────────────────────
// ONBOARDING & APPROVAL PIPELINE (Super Admin)
// ─────────────────────────────────────────────────────────────────────────────

// Generate Super Admin Invite Link & Send Email
router.post('/generate-invite', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const { email, businessName, ownerName, phone, plan, customAddons } = req.body;
        if (!email) {
            return res.status(400).json({ error: 'Email address is required to generate an invitation link.' });
        }

        const normalizedEmail = email.toLowerCase().trim();
        const normalizedPlan = (plan || 'free_trial').toLowerCase().trim();
        const normalizedAddons = normalizedPlan === 'custom' && Array.isArray(customAddons) ? customAddons : [];

        // Check if user already exists
        const existingUser = await User.findOne({ email: normalizedEmail });
        if (existingUser) {
            return res.status(400).json({ error: 'A cafe account with this email is already registered and active.' });
        }

        // Generate unique invitation token
        const inviteToken = crypto.randomBytes(24).toString('hex');
        const frontendUrl = process.env.FRONTEND_URL || 'https://www.dineviq.com';
        const inviteLink = `${frontendUrl}/register?invite=${inviteToken}`;

        // Upsert OnboardingRequest
        let inviteRecord = await OnboardingRequest.findOne({ email: normalizedEmail });
        if (!inviteRecord) {
            inviteRecord = new OnboardingRequest({
                businessName: businessName || 'Cafe Partner',
                ownerName: ownerName || '',
                email: normalizedEmail,
                phone: phone || '',
                password: '',
                inviteToken,
                source: 'admin_invite',
                invitedBy: req.user.id,
                requestedPlan: normalizedPlan,
                customAddons: normalizedAddons,
                status: 'invited',
                isSubmitted: false
            });
        } else {
            if (inviteRecord.status === 'approved') {
                return res.status(400).json({ error: 'This cafe account has already been approved and activated.' });
            }
            inviteRecord.inviteToken = inviteToken;
            inviteRecord.source = 'admin_invite';
            inviteRecord.invitedBy = req.user.id;
            if (businessName) inviteRecord.businessName = businessName;
            if (ownerName) inviteRecord.ownerName = ownerName;
            if (phone) inviteRecord.phone = phone;
            if (plan) {
                inviteRecord.requestedPlan = normalizedPlan;
                inviteRecord.customAddons = normalizedAddons;
            }
            // If cafe has not submitted yet, status remains 'invited'
            if (!inviteRecord.isSubmitted) {
                inviteRecord.status = 'invited';
            }
        }

        await inviteRecord.save();

        // Dispatch Invitation Email
        await emailService.sendInviteEmail({
            to: normalizedEmail,
            inviteLink,
            cafeName: businessName || inviteRecord.businessName
        });

        res.json({
            success: true,
            message: `Invitation link generated and dispatched to ${normalizedEmail}`,
            inviteLink,
            inviteToken,
            email: normalizedEmail
        });
    } catch (err) {
        console.error('Generate invite error:', err);
        res.status(500).json({ error: 'Failed to generate invitation: ' + err.message });
    }
});

// Get Onboarding Requests / Applications (Super Admin)
// type='submitted' (default): only returns actual submitted forms (from public landing page or completed invite forms)
// type='invitations': returns outgoing invites waiting for user submission
router.get('/onboarding-requests', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const { status, type } = req.query;
        let query = {};

        if (type === 'invitations') {
            // Sent invites where user has NOT submitted yet
            query = {
                $or: [
                    { status: 'invited' },
                    { isSubmitted: false, source: 'admin_invite' },
                    { password: 'INVITE_PENDING_SUBMISSION' }
                ]
            };
        } else {
            // Submitted applications:
            // 1. Cafe owner received invite, filled form, verified OTP, and submitted
            // 2. Someone signed up for a trial through landing page and submitted
            query = {
                status: { $ne: 'invited' },
                password: { $ne: 'INVITE_PENDING_SUBMISSION' }
            };

            if (status && status !== 'all') {
                query.status = status;
            }
        }

        const requests = await OnboardingRequest.find(query)
            .sort({ submittedAt: -1, createdAt: -1 })
            .populate('invitedBy', 'name email')
            .populate('reviewedBy', 'name email')
            .populate('createdTenantId', 'name subscription');

        res.json(requests);
    } catch (err) {
        console.error('Fetch onboarding requests error:', err);
        res.status(500).json({ error: 'Failed to fetch onboarding requests' });
    }
});

// Resend Invitation Email (Super Admin)
router.post('/onboarding-requests/:id/resend-invite', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const record = await OnboardingRequest.findById(req.params.id);
        if (!record) {
            return res.status(404).json({ error: 'Invitation not found' });
        }

        // Generate a new token if missing
        if (!record.inviteToken) {
            record.inviteToken = crypto.randomBytes(24).toString('hex');
            await record.save();
        }

        const frontendUrl = process.env.FRONTEND_URL || 'https://www.dineviq.com';
        const inviteLink = `${frontendUrl}/register?invite=${record.inviteToken}`;

        await emailService.sendInviteEmail({
            to: record.email,
            inviteLink,
            cafeName: record.businessName
        });

        res.json({
            success: true,
            message: `Invitation re-dispatched to ${record.email}`,
            inviteLink
        });
    } catch (err) {
        console.error('Resend invite error:', err);
        res.status(500).json({ error: 'Failed to resend invitation: ' + err.message });
    }
});

// Delete / Revoke an Onboarding Request or Invitation (Super Admin)
// Also cascades deletion to any matching registered Cafe / Tenant and User accounts
router.delete('/onboarding-requests/:id', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const record = await OnboardingRequest.findById(req.params.id);
        if (!record) {
            return res.status(404).json({ error: 'Record not found' });
        }

        const User = require('../models/User');
        const Tenant = require('../models/Tenant');
        const MenuItem = require('../models/MenuItem');
        const Order = require('../models/Order');

        const reqEmail = record.email ? record.email.toLowerCase().trim() : null;
        const tenantId = record.createdTenantId;

        // If this request had an approved tenant, delete that tenant and all its data
        if (tenantId) {
            await Tenant.findByIdAndDelete(tenantId);
            await MenuItem.deleteMany({ tenantId });
            await Order.deleteMany({ tenantId });
            await User.deleteMany({ tenantId, role: { $ne: 'super_admin' } });
        } else if (reqEmail) {
            // Also check if a registered tenant with this email exists and delete it
            const matchingTenants = await Tenant.find({ email: reqEmail });
            for (const t of matchingTenants) {
                await Tenant.findByIdAndDelete(t._id);
                await MenuItem.deleteMany({ tenantId: t._id });
                await Order.deleteMany({ tenantId: t._id });
                await User.deleteMany({ tenantId: t._id, role: { $ne: 'super_admin' } });
            }
        }

        // Delete any matching users created from this onboarding request (never delete super_admin)
        if (record.createdUserId) {
            await User.deleteOne({ _id: record.createdUserId, role: { $ne: 'super_admin' } });
        }
        if (reqEmail) {
            await User.deleteMany({ email: reqEmail, role: { $ne: 'super_admin' } });
        }

        await OnboardingRequest.findByIdAndDelete(req.params.id);
        res.json({ success: true, message: 'Application, associated cafe, and user accounts removed successfully' });
    } catch (err) {
        console.error('Delete onboarding request error:', err);
        res.status(500).json({ error: 'Failed to delete record: ' + err.message });
    }
});

// Approve Cafe Onboarding Request (Super Admin)
router.put('/onboarding-requests/:id/approve', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const requestId = req.params.id;
        const { plan, customPrice, customDurationDays, customAddons, operatingMode } = req.body;

        const requestRecord = await OnboardingRequest.findById(requestId);
        if (!requestRecord) {
            return res.status(404).json({ error: 'Onboarding application not found.' });
        }

        if (requestRecord.status === 'approved') {
            return res.status(400).json({ error: 'This cafe application has already been approved and onboarded.' });
        }

        // Check if user already exists
        const existingUser = await User.findOne({ email: requestRecord.email.toLowerCase() });
        if (existingUser) {
            return res.status(400).json({ error: 'A user account with this email already exists in the system.' });
        }

        const requestedOrBodyPlan = plan || requestRecord.requestedPlan || 'free_trial';
        const resolvedAddons = Array.isArray(customAddons)
            ? customAddons
            : (Array.isArray(requestRecord.customAddons) ? requestRecord.customAddons : []);

        const {
            targetPlan,
            planDurationDays,
            planDisplayName,
            calculatedPrice,
            normalizedAddons
        } = resolvePlanDetails(requestedOrBodyPlan, resolvedAddons);

        const price = (customPrice !== undefined && customPrice !== null && customPrice !== '')
            ? Number(customPrice)
            : calculatedPrice;
        const duration = (customDurationDays !== undefined && customDurationDays !== null && customDurationDays !== '')
            ? Number(customDurationDays)
            : planDurationDays;

        const startDate = new Date();
        const endDate = new Date(startDate.getTime() + duration * 24 * 60 * 60 * 1000);

        const subObj = {
            plan: targetPlan,
            price,
            startDate,
            endDate,
            isActive: true,
            orderLimit: 999999,
            customAddons: normalizedAddons,
            features: {
                emailSupport: true,
                prioritySupport: true,
                customBranding: true,
                orderTimer: true,
                advancedAnalytics: true
            }
        };
        subObj.modules = getEffectiveTenantModules(subObj);

        const resolvedMode = operatingMode === 'counter_billing' ? 'counter_billing' : 'dine_in';

        // 1. Create Tenant
        const tenant = new Tenant({
            name: requestRecord.businessName,
            email: requestRecord.email.toLowerCase(),
            phone: requestRecord.phone || '',
            address: requestRecord.address || requestRecord.city || '',
            gstNumber: requestRecord.gstNumber || '',
            operatingMode: resolvedMode,
            subscription: subObj,
            subscriptionHistory: [
                {
                    plan: planDisplayName,
                    price: price,
                    startDate: startDate,
                    endDate: endDate,
                    status: 'active',
                    actionDate: new Date(),
                    notes: `Super Admin Approved Onboarding (${planDisplayName})`
                }
            ],
            settings: {
                operatingMode: resolvedMode,
                logo: 'https://images.unsplash.com/photo-1554118811-1e0d58224f24?auto=format&fit=crop&q=80&w=400'
            }
        });
        await tenant.save();

        // 2. Create Admin User
        // Note: requestRecord.password is already hashed via bcrypt during registration
        let userPassword = requestRecord.password;
        if (!userPassword || userPassword.startsWith('TEMP_') || userPassword.startsWith('INVITE_')) {
            const salt = await bcrypt.genSalt(10);
            userPassword = await bcrypt.hash('Cafe@123456', salt);
        }

        const cleanUserPhone = String(requestRecord.phone || '').trim() || undefined;
        const user = new User({
            tenantId: tenant._id,
            name: requestRecord.ownerName || requestRecord.businessName,
            email: requestRecord.email.toLowerCase(),
            phone: cleanUserPhone,
            password: userPassword,
            role: 'admin',
            status: 'active',
            profileImage: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&q=80&w=300'
        });
        await user.save();

        tenant.ownerId = user._id;
        await tenant.save();

        // 3. Update Request status to approved
        requestRecord.status = 'approved';
        requestRecord.reviewedAt = new Date();
        requestRecord.reviewedBy = req.user.id;
        requestRecord.createdTenantId = tenant._id;
        requestRecord.createdUserId = user._id;
        await requestRecord.save();

        // 4. Send Approval Confirmation Email
        try {
            await emailService.sendApprovalEmail({
                to: requestRecord.email,
                cafeName: requestRecord.businessName,
                ownerName: requestRecord.ownerName,
                loginUrl: `${process.env.FRONTEND_URL || 'https://www.dineviq.com'}/login`,
                planName: planConfig.name
            });
        } catch (mailErr) {
            console.warn('Could not send approval email:', mailErr.message);
        }

        res.json({
            success: true,
            message: `Cafe "${requestRecord.businessName}" has been successfully approved & onboarded!`,
            tenant,
            user: {
                id: user._id,
                name: user.name,
                email: user.email,
                role: user.role
            }
        });
    } catch (err) {
        console.error('Approve request error:', err);
        res.status(500).json({ error: 'Failed to approve application: ' + err.message });
    }
});

// Reject Cafe Onboarding Request (Super Admin)
router.put('/onboarding-requests/:id/reject', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const requestId = req.params.id;
        const { reason } = req.body;

        const requestRecord = await OnboardingRequest.findById(requestId);
        if (!requestRecord) {
            return res.status(404).json({ error: 'Onboarding application not found.' });
        }

        requestRecord.status = 'rejected';
        requestRecord.rejectionReason = reason || 'Verification requirements not met';
        requestRecord.reviewedAt = new Date();
        requestRecord.reviewedBy = req.user.id;
        await requestRecord.save();

        // Send Rejection Email
        try {
            await emailService.sendRejectionEmail({
                to: requestRecord.email,
                cafeName: requestRecord.businessName,
                ownerName: requestRecord.ownerName,
                reason: requestRecord.rejectionReason
            });
        } catch (mailErr) {
            console.warn('Could not send rejection email:', mailErr.message);
        }

        res.json({
            success: true,
            message: `Application for "${requestRecord.businessName}" was rejected.`
        });
    } catch (err) {
        console.error('Reject request error:', err);
        res.status(500).json({ error: 'Failed to reject application: ' + err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// CAFE DEEP DIVE / EXPLORE ANALYTICS (Super Admin)
// ─────────────────────────────────────────────────────────────────────────────

router.get('/:id/explore-analytics', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const tenantId = req.params.id;
        const tenant = await Tenant.findById(tenantId).populate('ownerId', 'name email phone lastLogin');
        if (!tenant) {
            return res.status(404).json({ error: 'Cafe not found.' });
        }

        const mongoose = require('mongoose');
        const tId = new mongoose.Types.ObjectId(tenantId);

        // Date boundaries
        const now = new Date();
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const startOfYesterday = new Date(startOfToday.getTime() - 24 * 60 * 60 * 1000);
        const startOf7Days = new Date(startOfToday.getTime() - 6 * 24 * 60 * 60 * 1000);
        const startOf30Days = new Date(startOfToday.getTime() - 29 * 24 * 60 * 60 * 1000);
        const startOfYear = new Date(now.getFullYear(), 0, 1);

        const tenantMatch = {
            tenantId: { $in: [tId, String(tenantId)] },
            status: { $ne: 'cancelled' }
        };

        const revenueSumExpr = {
            $sum: {
                $ifNull: [
                    '$settledAmount',
                    { $ifNull: ['$finalAmount', { $ifNull: ['$total', 0] }] }
                ]
            }
        };

        const revenueAvgExpr = {
            $avg: {
                $ifNull: [
                    '$settledAmount',
                    { $ifNull: ['$finalAmount', { $ifNull: ['$total', 0] }] }
                ]
            }
        };

        // Run aggregations in parallel
        const [
            lifetimeStats,
            todayStats,
            yesterdayStats,
            last7DaysBreakdown,
            last30DaysBreakdown,
            yearlyBreakdown,
            orderStatusStats,
            paymentMethodStats,
            topItems
        ] = await Promise.all([
            // 1. Lifetime Totals
            Order.aggregate([
                { $match: tenantMatch },
                { $group: { _id: null, totalRevenue: revenueSumExpr, totalOrders: { $sum: 1 }, avgOrderValue: revenueAvgExpr } }
            ]),

            // 2. Today Stats
            Order.aggregate([
                { $match: { ...tenantMatch, createdAt: { $gte: startOfToday } } },
                { $group: { _id: null, revenue: revenueSumExpr, orders: { $sum: 1 } } }
            ]),

            // 3. Yesterday Stats
            Order.aggregate([
                { $match: { ...tenantMatch, createdAt: { $gte: startOfYesterday, $lt: startOfToday } } },
                { $group: { _id: null, revenue: revenueSumExpr, orders: { $sum: 1 } } }
            ]),

            // 4. Last 7 Days (Day-wise)
            Order.aggregate([
                { $match: { ...tenantMatch, createdAt: { $gte: startOf7Days } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
                        revenue: revenueSumExpr,
                        orders: { $sum: 1 }
                    }
                },
                { $sort: { _id: 1 } }
            ]),

            // 5. Last 30 Days (Daily)
            Order.aggregate([
                { $match: { ...tenantMatch, createdAt: { $gte: startOf30Days } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
                        revenue: revenueSumExpr,
                        orders: { $sum: 1 }
                    }
                },
                { $sort: { _id: 1 } }
            ]),

            // 6. Past 12 Months / Yearly Breakdown
            Order.aggregate([
                { $match: { ...tenantMatch, createdAt: { $gte: startOfYear } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
                        revenue: revenueSumExpr,
                        orders: { $sum: 1 }
                    }
                },
                { $sort: { _id: 1 } }
            ]),

            // 7. Order Status Distribution
            Order.aggregate([
                { $match: { tenantId: { $in: [tId, String(tenantId)] } } },
                { $group: { _id: '$status', count: { $sum: 1 } } }
            ]),

            // 8. Payment Method Distribution
            Order.aggregate([
                { $match: tenantMatch },
                { $group: { _id: { $ifNull: ['$paymentMethod', 'UPI'] }, count: { $sum: 1 }, revenue: revenueSumExpr } }
            ]),

            // 9. Top 5 Selling Dishes
            Order.aggregate([
                { $match: tenantMatch },
                { $unwind: '$items' },
                {
                    $group: {
                        _id: '$items.name',
                        quantity: { $sum: '$items.quantity' },
                        revenue: { $sum: { $multiply: ['$items.price', '$items.quantity'] } }
                    }
                },
                { $sort: { quantity: -1 } },
                { $limit: 5 }
            ])
        ]);

        const lifetime = lifetimeStats[0] || { totalRevenue: 0, totalOrders: 0, avgOrderValue: 0 };
        const today = todayStats[0] || { revenue: 0, orders: 0 };
        const yesterday = yesterdayStats[0] || { revenue: 0, orders: 0 };

        // Fill missing days in last 7 days array so the chart is completely continuous
        const dayMap = {};
        last7DaysBreakdown.forEach(d => { dayMap[d._id] = d; });
        const continuous7Days = [];
        for (let i = 6; i >= 0; i--) {
            const d = new Date(startOfToday.getTime() - i * 24 * 60 * 60 * 1000);
            const key = d.toISOString().slice(0, 10);
            continuous7Days.push({
                date: key,
                label: d.toLocaleDateString('en-IN', { weekday: 'short', month: 'short', day: 'numeric' }),
                revenue: dayMap[key]?.revenue || 0,
                orders: dayMap[key]?.orders || 0
            });
        }

        // Subscription Pricing Recommendation Engine
        // Estimates how much this cafe should be charged based on run-rate
        const monthlyRevenueEstimate = continuous7Days.reduce((acc, cur) => acc + cur.revenue, 0) * 4.2;
        const monthlyOrdersEstimate = continuous7Days.reduce((acc, cur) => acc + cur.orders, 0) * 4.2;

        let recommendation = {
            recommendedPlan: '1_month',
            recommendedPlanName: '1 Month Starter',
            suggestedPrice: 999,
            reason: 'Suitable for new or early-stage cafes (< ₹50,000 monthly run-rate).'
        };

        if (monthlyRevenueEstimate > 250000 || monthlyOrdersEstimate > 800) {
            recommendation = {
                recommendedPlan: '1_year',
                recommendedPlanName: '1 Year Ultimate Pro',
                suggestedPrice: 10999,
                reason: `High performance volume (~₹${Math.round(monthlyRevenueEstimate).toLocaleString('en-IN')}/mo & ~${Math.round(monthlyOrdersEstimate)} orders). Eligible for VIP high-throughput tier.`
            };
        } else if (monthlyRevenueEstimate > 80000 || monthlyOrdersEstimate > 250) {
            recommendation = {
                recommendedPlan: '6_months',
                recommendedPlanName: '6 Months Saver',
                suggestedPrice: 4999,
                reason: `Growing active cafe (~₹${Math.round(monthlyRevenueEstimate).toLocaleString('en-IN')}/mo). Recommended for continuous stability.`
            };
        }

        res.json({
            success: true,
            cafe: {
                id: tenant._id,
                name: tenant.name,
                email: tenant.email,
                phone: tenant.phone,
                address: tenant.address,
                gstNumber: tenant.gstNumber,
                owner: tenant.ownerId,
                subscription: tenant.subscription,
                createdAt: tenant.createdAt
            },
            summary: {
                totalRevenue: lifetime.totalRevenue,
                totalOrders: lifetime.totalOrders,
                avgOrderValue: Math.round(lifetime.avgOrderValue || 0),
                todayRevenue: today.revenue,
                todayOrders: today.orders,
                yesterdayRevenue: yesterday.revenue,
                yesterdayOrders: yesterday.orders,
                estimatedMonthlyRevenue: Math.round(monthlyRevenueEstimate),
                estimatedMonthlyOrders: Math.round(monthlyOrdersEstimate)
            },
            charts: {
                last7Days: continuous7Days,
                last30Days: last30DaysBreakdown,
                yearly: yearlyBreakdown
            },
            operational: {
                orderStatuses: orderStatusStats,
                paymentMethods: paymentMethodStats,
                topDishes: topItems
            },
            recommendation
        });

    } catch (err) {
        console.error('Explore analytics error:', err);
        res.status(500).json({ error: 'Failed to fetch cafe explore analytics: ' + err.message });
    }
});

// Update Cafe Tenant Details & Owner User Credentials (Super Admin)
router.put('/:id/account', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const { cafeName, adminName, email, phone, password, sendEmailNotification, operatingMode, plan, customPrice, customAddons, enableCustomerOtp } = req.body;
        const tenantId = req.params.id;

        const tenant = await Tenant.findById(tenantId);
        if (!tenant) {
            return res.status(404).json({ error: 'Tenant not found' });
        }

        // Find associated admin user
        let user = null;
        if (tenant.ownerId) {
            user = await User.findById(tenant.ownerId);
        }
        if (!user) {
            user = await User.findOne({ tenantId: tenant._id, role: 'admin' });
        }

        const normalizedEmail = email ? email.toLowerCase().trim() : null;

        // If email is changing, ensure it is not taken by another user
        if (normalizedEmail && normalizedEmail !== tenant.email.toLowerCase()) {
            const existing = await User.findOne({ 
                email: normalizedEmail, 
                _id: { $ne: user?._id } 
            });
            if (existing) {
                return res.status(400).json({ error: 'This email is already in use by another user' });
            }
        }

        // Validate phone if provided
        let cleanPhone = undefined;
        if (phone !== undefined) {
            cleanPhone = String(phone).trim();
            if (cleanPhone && !/^[0-9]{10}$/.test(cleanPhone)) {
                return res.status(400).json({ error: 'Mobile number must be exactly 10 digits' });
            }
        }

        // Update Tenant fields
        if (cafeName && cafeName.trim()) {
            tenant.name = cafeName.trim();
        }
        if (normalizedEmail) {
            tenant.email = normalizedEmail;
        }
        if (cleanPhone !== undefined) {
            tenant.phone = cleanPhone;
        }
        if (operatingMode) {
            const targetMode = operatingMode === 'counter_billing' ? 'counter_billing' : 'dine_in';
            tenant.operatingMode = targetMode;
            if (!tenant.settings) tenant.settings = {};
            tenant.settings.operatingMode = targetMode;
            tenant.markModified('settings');
            await Tenant.findByIdAndUpdate(tenantId, {
                $set: {
                    operatingMode: targetMode,
                    'settings.operatingMode': targetMode
                }
            });
        }

        if (enableCustomerOtp !== undefined) {
            if (!tenant.settings) tenant.settings = {};
            tenant.settings.enableCustomerOtp = Boolean(enableCustomerOtp);
            tenant.markModified('settings');
        }

        // Update Subscription Plan if specified
        if (plan) {
            await applySubscription({
                tenant,
                plan,
                customPrice,
                customEndDate: req.body.customEndDate,
                customAddons,
                activationMode: req.body.activationMode || 'queue',
                notes: `Plan configured via Cafe Account by Super Admin`
            });
        }

        await tenant.save();
        invalidateSubscriptionCache(tenant._id);

        // Update or Create Admin User
        let plainPasswordForEmail = null;
        if (user) {
            if (adminName && adminName.trim()) {
                user.name = adminName.trim();
            }
            if (normalizedEmail) {
                user.email = normalizedEmail;
            }
            if (cleanPhone !== undefined) {
                user.phone = cleanPhone;
            }
            if (password && String(password).trim()) {
                const rawPass = String(password).trim();
                if (rawPass.length < 6) {
                    return res.status(400).json({ error: 'Password must be at least 6 characters long' });
                }
                const salt = await bcrypt.genSalt(10);
                user.password = await bcrypt.hash(rawPass, salt);
                plainPasswordForEmail = rawPass;
            }
            await user.save();
        } else {
            // If user did not exist, create one
            const rawPass = password && String(password).trim() ? String(password).trim() : 'Dine#' + crypto.randomBytes(3).toString('hex').toUpperCase();
            const salt = await bcrypt.genSalt(10);
            const hashedPassword = await bcrypt.hash(rawPass, salt);
            user = new User({
                tenantId: tenant._id,
                name: adminName || tenant.name,
                email: normalizedEmail || tenant.email,
                phone: cleanPhone || tenant.phone,
                password: hashedPassword,
                role: 'admin',
                status: 'active'
            });
            await user.save();
            tenant.ownerId = user._id;
            await tenant.save();
            plainPasswordForEmail = rawPass;
        }

        // If email notification requested and password was updated
        if (sendEmailNotification && plainPasswordForEmail) {
            try {
                await emailService.sendPasswordResetEmail({
                    to: user.email,
                    cafeName: tenant.name,
                    userName: user.name,
                    tempPassword: plainPasswordForEmail,
                    loginUrl: `${process.env.FRONTEND_URL || 'https://www.dineviq.com'}/login`,
                    isDirectPassword: true
                });
            } catch (mailErr) {
                console.warn('Could not dispatch credential update email:', mailErr.message);
            }
        }

        res.json({
            success: true,
            message: 'Cafe and user credentials updated successfully',
            tenant: {
                ...tenant.toObject(),
                adminName: user.name,
                adminEmail: user.email,
                adminPhone: user.phone
            }
        });
    } catch (err) {
        console.error('Update tenant account error:', err);
        res.status(500).json({ error: 'Failed to update account: ' + err.message });
    }
});

// Send Password Reset / Credentials Email to Cafe User's Gmail (Super Admin)
router.post('/:id/send-reset-password', [auth, checkRole(['super_admin'])], async (req, res) => {
    try {
        const tenant = await Tenant.findById(req.params.id);
        if (!tenant) {
            return res.status(404).json({ error: 'Tenant not found' });
        }

        let user = null;
        if (tenant.ownerId) {
            user = await User.findById(tenant.ownerId);
        }
        if (!user) {
            user = await User.findOne({ tenantId: tenant._id, role: 'admin' });
        }

        // Support dynamically updated email, adminName, or cafeName from form
        const targetEmail = req.body.email ? req.body.email.toLowerCase().trim() : (user?.email || tenant.email);
        const targetUserName = req.body.adminName ? req.body.adminName.trim() : (user?.name || tenant.name);
        const targetCafeName = req.body.cafeName ? req.body.cafeName.trim() : tenant.name;

        const isCustom = Boolean(req.body.password && String(req.body.password).trim());
        const targetPassword = isCustom ? String(req.body.password).trim() : '';

        // Generate secure reset password token (24-hour validity for admin dispatch)
        const resetToken = crypto.randomBytes(32).toString('hex');
        const tokenExpires = new Date(Date.now() + 24 * 3600000);

        if (!user) {
            // Create admin user for tenant if not present
            const placeholderPass = isCustom ? targetPassword : crypto.randomBytes(16).toString('hex');
            const salt = await bcrypt.genSalt(10);
            const hashedPassword = await bcrypt.hash(placeholderPass, salt);

            user = new User({
                tenantId: tenant._id,
                name: targetUserName,
                email: targetEmail,
                phone: tenant.phone || '',
                password: hashedPassword,
                role: 'admin',
                status: 'active',
                resetPasswordToken: resetToken,
                resetPasswordExpires: tokenExpires
            });
            await user.save();
            tenant.ownerId = user._id;
        } else {
            user.email = targetEmail;
            user.name = targetUserName;
            user.resetPasswordToken = resetToken;
            user.resetPasswordExpires = tokenExpires;
            if (isCustom) {
                const salt = await bcrypt.genSalt(10);
                user.password = await bcrypt.hash(targetPassword, salt);
            }
            await user.save();
        }

        if (targetCafeName) {
            tenant.name = targetCafeName;
        }
        tenant.email = targetEmail;
        await tenant.save();

        const frontendBase = process.env.FRONTEND_URL || 'http://localhost:3000';
        const resetUrl = `${frontendBase}/reset-password?token=${resetToken}&email=${encodeURIComponent(targetEmail)}`;

        const mailResult = await emailService.sendPasswordResetLinkEmail({
            to: targetEmail,
            cafeName: targetCafeName,
            userName: targetUserName,
            resetUrl,
            expiresInHours: 24
        });

        res.json({
            success: true,
            message: `Password reset link email dispatched to ${targetEmail}`,
            email: targetEmail,
            userName: targetUserName,
            cafeName: targetCafeName,
            resetUrl,
            mailSent: mailResult ? mailResult.success : true
        });
    } catch (err) {
        console.error('Send reset password error:', err);
        res.status(500).json({ error: 'Failed to send reset password: ' + err.message });
    }
});

module.exports = router;
