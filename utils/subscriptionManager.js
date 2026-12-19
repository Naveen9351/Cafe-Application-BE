const Tenant = require('../models/Tenant');
const { invalidateSubscriptionCache } = require('../middleware/checkSubscription');
const {
    PLAN_TIERS,
    getEffectiveTenantModules,
    calculateCustomPlanPrice
} = require('../config/subscriptionPlans');

/**
 * Resolves standard plan metadata (duration, default price, display name)
 */
function resolvePlanDetails(plan, customAddons = []) {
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

    const normalizedAddons = Array.isArray(customAddons) ? customAddons : [];
    let calculatedPrice = planDefaultPrice;
    if (targetPlan === 'custom') {
        calculatedPrice = calculateCustomPlanPrice(normalizedAddons);
        planDisplayName = `Custom Plan (₹${calculatedPrice})`;
    }

    return {
        targetPlan,
        planDurationDays,
        planDisplayName,
        calculatedPrice,
        normalizedAddons
    };
}

/**
 * Checks if current subscription is expired or inactive, and promotes the next queued subscription.
 * Returns true if modifications were saved to the tenant.
 */
async function checkAndActivateQueuedSubscription(tenant) {
    if (!tenant) return false;
    const now = new Date();
    const sub = tenant.subscription || {};

    const isCurrentExpired = !sub.isActive || (sub.endDate && new Date(sub.endDate) <= now);
    if (!isCurrentExpired) {
        return false;
    }

    // Do NOT auto-promote a queued plan if the current plan was manually deactivated/revoked
    if (sub.deactivatedAt) {
        return false;
    }

    // Check if there is a subscription waiting in queue
    if (tenant.subscriptionQueue && tenant.subscriptionQueue.length > 0) {
        const nextPlan = tenant.subscriptionQueue.shift();

        // 1. Mark existing active logs in history as expired
        if (tenant.subscriptionHistory && tenant.subscriptionHistory.length > 0) {
            tenant.subscriptionHistory.forEach(item => {
                if (item.status === 'active' || (item.endDate && new Date(item.endDate) <= now)) {
                    item.status = 'expired';
                }
            });
        } else {
            tenant.subscriptionHistory = [];
        }

        // 2. Set new dates for nextPlan starting today
        const startDate = now;
        const durationDays = nextPlan.durationDays || 30;
        const endDate = new Date(startDate.getTime() + durationDays * 24 * 60 * 60 * 1000);

        const subObj = {
            plan: nextPlan.plan,
            price: nextPlan.price || 0,
            startDate: startDate,
            endDate: endDate,
            isActive: true,
            orderLimit: 999999,
            orderCount: 0,
            customAddons: nextPlan.customAddons || [],
            features: {
                emailSupport: true,
                prioritySupport: true,
                customBranding: true,
                orderTimer: true,
                advancedAnalytics: true
            }
        };
        subObj.modules = getEffectiveTenantModules(subObj);
        tenant.subscription = subObj;

        // 3. Update or push history item
        const historyIdx = tenant.subscriptionHistory.findIndex(h => h.status === 'queued' && (h.plan === nextPlan.planDisplayName || h.plan === nextPlan.plan));
        if (historyIdx !== -1) {
            tenant.subscriptionHistory[historyIdx].status = 'active';
            tenant.subscriptionHistory[historyIdx].startDate = startDate;
            tenant.subscriptionHistory[historyIdx].endDate = endDate;
            tenant.subscriptionHistory[historyIdx].actionDate = now;
            tenant.subscriptionHistory[historyIdx].notes = (tenant.subscriptionHistory[historyIdx].notes || '') + ' | Activated automatically from queue';
        } else {
            tenant.subscriptionHistory.push({
                plan: nextPlan.planDisplayName || nextPlan.plan,
                price: nextPlan.price,
                startDate: startDate,
                endDate: endDate,
                status: 'active',
                actionDate: now,
                notes: `Auto-activated from queue as previous plan ended`
            });
        }

        if (nextPlan.operatingMode) {
            tenant.operatingMode = nextPlan.operatingMode;
            if (tenant.settings) tenant.settings.operatingMode = nextPlan.operatingMode;
        }

        tenant.markModified('subscription');
        tenant.markModified('subscriptionQueue');
        tenant.markModified('subscriptionHistory');
        if (typeof tenant.save === 'function') {
            await tenant.save();
        } else {
            await Tenant.findByIdAndUpdate(tenant._id, {
                subscription: tenant.subscription,
                subscriptionQueue: tenant.subscriptionQueue,
                subscriptionHistory: tenant.subscriptionHistory,
                operatingMode: tenant.operatingMode,
                settings: tenant.settings
            });
        }
        invalidateSubscriptionCache(tenant._id);
        return true;
    } else {
        // If current plan is expired and no queue exists, ensure isActive is false
        if (sub.endDate && new Date(sub.endDate) <= now && sub.isActive) {
            tenant.subscription.isActive = false;
            tenant.markModified('subscription');
            if (typeof tenant.save === 'function') {
                await tenant.save();
            } else {
                await Tenant.findByIdAndUpdate(tenant._id, {
                    'subscription.isActive': false
                });
            }
            invalidateSubscriptionCache(tenant._id);
            return true;
        }
    }
    return false;
}

/**
 * Returns dynamic, normalized subscription history so that past expired plans never show as 'active'.
 * Also ensures queued plans show as 'queued' / 'waiting'.
 */
function getNormalizedSubscriptionHistory(tenant) {
    if (!tenant) return [];
    const now = new Date();
    const rawHistory = Array.isArray(tenant.subscriptionHistory) ? tenant.subscriptionHistory : [];
    const currentSub = tenant.subscription || {};

    let hasFoundActive = false;
    const normalized = new Array(rawHistory.length);

    // Walk backwards from latest to oldest: ONLY the latest un-deactivated, un-expired plan is 'active'
    for (let i = rawHistory.length - 1; i >= 0; i--) {
        const item = rawHistory[i];
        const itemObj = item.toObject ? item.toObject() : { ...item };
        const end = itemObj.endDate ? new Date(itemObj.endDate) : null;
        const s = (itemObj.status || '').toLowerCase();

        if (s === 'deactivated') {
            normalized[i] = { ...itemObj, status: 'deactivated' };
        } else if (s === 'queued' || s === 'waiting') {
            normalized[i] = { ...itemObj, status: 'queued' };
        } else if (s === 'superseded') {
            normalized[i] = { ...itemObj, status: 'superseded' };
        } else if (end && end < now) {
            normalized[i] = { ...itemObj, status: 'expired' };
        } else if (!hasFoundActive && currentSub.isActive && (!end || end >= now)) {
            // Exactly ONE single active plan allowed
            normalized[i] = { ...itemObj, status: 'active' };
            hasFoundActive = true;
        } else {
            // Every older plan before the current one is expired
            normalized[i] = { ...itemObj, status: 'expired' };
        }
    }

    // Also include any queued plans if not already reflected in history
    if (tenant.subscriptionQueue && tenant.subscriptionQueue.length > 0) {
        tenant.subscriptionQueue.forEach(q => {
            const alreadyInHistory = normalized.some(h => h && h.status === 'queued' && h.plan === (q.planDisplayName || q.plan));
            if (!alreadyInHistory) {
                normalized.push({
                    plan: q.planDisplayName || q.plan,
                    price: q.price,
                    startDate: q.startDate,
                    endDate: q.endDate,
                    status: 'queued',
                    actionDate: q.queuedAt || now,
                    notes: q.notes || 'Waiting in queue'
                });
            }
        });
    }

    // Return newest / last plan at the top
    return normalized.filter(Boolean).reverse();
}

/**
 * Main subscription application logic:
 * Handles 'overwrite' (expire previous and activate immediately) vs 'queue' (keep current and wait).
 */
async function applySubscription({
    tenant,
    plan,
    customPrice,
    customEndDate,
    customAddons,
    operatingMode,
    activationMode = 'queue', // 'overwrite' or 'queue'
    notes
}) {
    if (!tenant) throw new Error('Tenant is required');

    const now = new Date();
    const currentSub = tenant.subscription || {};
    const isCurrentlyActive = currentSub.isActive && currentSub.endDate && (new Date(currentSub.endDate) > now);

    const {
        targetPlan,
        planDurationDays,
        planDisplayName,
        calculatedPrice,
        normalizedAddons
    } = resolvePlanDetails(plan, customAddons || tenant.subscription?.customAddons);

    const price = (customPrice !== undefined && customPrice !== null && customPrice !== '')
        ? Number(customPrice)
        : calculatedPrice;

    if (!tenant.subscriptionQueue) tenant.subscriptionQueue = [];
    if (!tenant.subscriptionHistory) tenant.subscriptionHistory = [];

    // CASE 1: Plan is already active, AND mode is 'queue' (or continue) -> Send to Waiting Queue
    if (isCurrentlyActive && activationMode === 'queue') {
        let queueStartDate = new Date(currentSub.endDate);
        if (tenant.subscriptionQueue.length > 0) {
            const lastQueued = tenant.subscriptionQueue[tenant.subscriptionQueue.length - 1];
            if (lastQueued.endDate) {
                queueStartDate = new Date(lastQueued.endDate);
            }
        }

        let queueEndDate;
        if (customEndDate) {
            queueEndDate = new Date(customEndDate);
        } else {
            queueEndDate = new Date(queueStartDate.getTime() + planDurationDays * 24 * 60 * 60 * 1000);
        }

        const queuedItem = {
            plan: targetPlan,
            planDisplayName,
            price,
            startDate: queueStartDate,
            endDate: queueEndDate,
            durationDays: planDurationDays,
            customAddons: normalizedAddons,
            modules: getEffectiveTenantModules({ plan: targetPlan, customAddons: normalizedAddons }),
            operatingMode: operatingMode || tenant.operatingMode,
            notes: notes || `Queued: Will activate on ${queueStartDate.toLocaleDateString('en-IN')}`,
            queuedAt: now
        };

        tenant.subscriptionQueue.push(queuedItem);

        tenant.subscriptionHistory.push({
            plan: planDisplayName,
            price,
            startDate: queueStartDate,
            endDate: queueEndDate,
            status: 'queued',
            actionDate: now,
            notes: notes || `Queued (Waiting). Activates automatically after current plan on ${queueStartDate.toLocaleDateString('en-IN')}`
        });

        tenant.markModified('subscriptionQueue');
        tenant.markModified('subscriptionHistory');
        await tenant.save();

        return {
            mode: 'queued',
            message: `Plan queued successfully! It will automatically wait and activate on ${queueStartDate.toLocaleDateString('en-IN')} after current plan ends.`,
            startDate: queueStartDate,
            endDate: queueEndDate,
            planDisplayName,
            tenant
        };
    }

    // CASE 2: Mode is 'overwrite' OR no active plan currently running -> Activate Immediately
    if (isCurrentlyActive) {
        tenant.subscriptionHistory.forEach(item => {
            if (item.status === 'active') {
                item.status = 'superseded';
                item.notes = (item.notes || '') + ' | Overwritten by SuperAdmin';
            }
        });
    }

    // Clear any stale queued/waiting plans on explicit overwrite so they don't auto-revert later
    if (activationMode === 'overwrite' && tenant.subscriptionQueue && tenant.subscriptionQueue.length > 0) {
        tenant.subscriptionQueue = [];
        tenant.subscriptionHistory.forEach(item => {
            if (item.status === 'queued' || item.status === 'waiting') {
                item.status = 'deactivated';
                item.notes = (item.notes || '') + ' | Revoked on plan overwrite';
            }
        });
        tenant.markModified('subscriptionQueue');
    }

    const startDate = now;
    let endDate;
    if (customEndDate) {
        endDate = new Date(customEndDate);
    } else {
        endDate = new Date(Date.now() + planDurationDays * 24 * 60 * 60 * 1000);
    }

    const subObj = {
        plan: targetPlan,
        price,
        startDate,
        endDate,
        isActive: true,
        orderLimit: 999999,
        orderCount: tenant.subscription?.orderCount || 0,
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
    tenant.subscription = subObj;

    if (operatingMode) {
        const targetMode = operatingMode === 'counter_billing' ? 'counter_billing' : 'dine_in';
        tenant.operatingMode = targetMode;
        if (!tenant.settings) tenant.settings = {};
        tenant.settings.operatingMode = targetMode;
        tenant.markModified('settings');
    }

    tenant.subscriptionHistory.push({
        plan: planDisplayName,
        price,
        startDate,
        endDate,
        status: 'active',
        actionDate: now,
        notes: notes || `Activated by Super Admin${isCurrentlyActive ? ' (Overwritten active plan)' : ''}${operatingMode ? ` (${tenant.operatingMode})` : ''}`
    });

    tenant.markModified('subscription');
    tenant.markModified('subscriptionHistory');
    await tenant.save();
    invalidateSubscriptionCache(tenant._id);

    return {
        mode: 'active',
        message: `Plan ${planDisplayName} activated successfully! Valid until ${endDate.toLocaleDateString('en-IN')}`,
        startDate,
        endDate,
        planDisplayName,
        tenant
    };
}

module.exports = {
    resolvePlanDetails,
    checkAndActivateQueuedSubscription,
    getNormalizedSubscriptionHistory,
    applySubscription
};
