const Tenant = require('../models/Tenant');

// High-speed in-memory TTL cache for tenant subscription validation (60 seconds TTL)
const subscriptionCache = new Map();
const CACHE_TTL_MS = 60 * 1000; // 60 seconds

function invalidateSubscriptionCache(tenantId) {
    if (tenantId) {
        subscriptionCache.delete(tenantId.toString());
    }
}

const checkSubscriptionMiddleware = async (req, res, next) => {
    // Skip check for super_admin
    if (req.user && req.user.role === 'super_admin') {
        return next();
    }

    const tenantId = req.tenantId || req.user?.tenantId || req.headers['x-tenant-id'] || req.body?.tenantId;

    if (!tenantId) {
        return next();
    }

    const tenantKey = tenantId.toString();
    const cached = subscriptionCache.get(tenantKey);
    const now = Date.now();

    let tenantData;

    if (cached && (now - cached.timestamp < CACHE_TTL_MS)) {
        tenantData = cached.data;
    } else {
        try {
            const tenant = await Tenant.findById(tenantId)
                .select('subscription name logo settings')
                .lean();

            if (!tenant) {
                return res.status(404).json({ error: 'Tenant not found' });
            }

            tenantData = tenant;
            subscriptionCache.set(tenantKey, {
                timestamp: now,
                data: tenant
            });
        } catch (err) {
            console.error('Subscription check error:', err);
            return res.status(500).json({ error: 'Server error checking subscription' });
        }
    }

    const isSubInactive = !tenantData.subscription || !tenantData.subscription.isActive;
    const isSubExpired = tenantData.subscription?.endDate && (new Date() > new Date(tenantData.subscription.endDate));

    if (isSubInactive || isSubExpired) {
        // Attempt to check & promote any waiting queued plan before blocking
        try {
            const { checkAndActivateQueuedSubscription } = require('../utils/subscriptionManager');
            const fullTenant = await Tenant.findById(tenantId);
            if (fullTenant && fullTenant.subscriptionQueue && fullTenant.subscriptionQueue.length > 0) {
                const promoted = await checkAndActivateQueuedSubscription(fullTenant);
                if (promoted && fullTenant.subscription?.isActive && (new Date() <= new Date(fullTenant.subscription.endDate))) {
                    tenantData = fullTenant.toObject();
                    req.tenant = tenantData;
                    return next();
                }
            }
        } catch (e) {
            console.error('Queue promotion error in middleware:', e);
        }

        if (isSubExpired) {
            return res.status(403).json({ error: 'Subscription expired. Please renew.' });
        }
        return res.status(403).json({ error: 'Subscription is inactive. Please contact support.' });
    }

    req.tenant = tenantData;
    next();
};

module.exports = checkSubscriptionMiddleware;
module.exports.invalidateSubscriptionCache = invalidateSubscriptionCache;

