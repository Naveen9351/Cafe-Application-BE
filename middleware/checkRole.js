/**
 * Middleware to check if the user has one of the required roles or specific permission(s).
 * Usage: router.get('/protected', auth, checkRole(['admin', 'super_admin'], 'access_reports'), handler);
 */
module.exports = (roles = [], requiredPermKey = null) => {
    const normalizedRoles = Array.isArray(roles)
        ? roles.map(r => String(r).toLowerCase().trim())
        : [];
    const permKeys = Array.isArray(requiredPermKey)
        ? requiredPermKey
        : (requiredPermKey ? [requiredPermKey] : []);

    return async (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const userRole = String(req.user.role || '').toLowerCase().trim();

        // Allow super_admin and admin to access
        if (userRole === 'super_admin' || userRole === 'admin') {
            return next();
        }

        if (normalizedRoles.includes(userRole)) {
            return next();
        }

        // Check if user has explicit permission matching the required module/action
        let perms = req.user.permissions;
        if (!perms && req.user.id) {
            try {
                const User = require('../models/User');
                const u = await User.findById(req.user.id).select('permissions role').lean();
                if (u) perms = u.permissions;
            } catch (e) {}
        }

        if (permKeys.length > 0 && perms && permKeys.some(k => Boolean(perms[k]))) {
            return next();
        }

        return res.status(403).json({
            error: `Access denied. Required role: ${normalizedRoles.join(', ')}`
        });
    };
};
