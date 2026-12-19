const jwt = require('jsonwebtoken');
const User = require('../models/User');

module.exports = async (req, res, next) => {
  // Get token from header
  const token = req.header('x-auth-token') || req.header('Authorization')?.replace('Bearer ', '');

  if (!token) {
    return res.status(401).json({ error: 'No token, authorization denied' });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = decoded; // { id, role, tenantId, ... }

    // Load live role, status, and granular permissions for User tokens
    if (decoded.id && decoded.role !== 'customer') {
      const dbUser = await User.findById(decoded.id)
        .select('role status permissions tenantId name')
        .lean();

      if (dbUser) {
        if (dbUser.status && dbUser.status !== 'active') {
          return res.status(401).json({ error: 'Account is inactive or suspended' });
        }
        req.user.role = dbUser.role || decoded.role;
        req.user.permissions = dbUser.permissions || {};
        req.user.name = dbUser.name || decoded.name;
        if (dbUser.tenantId) {
          req.user.tenantId = dbUser.tenantId;
        }
      }
    }

    // Convenience for tenancy
    if (req.user.tenantId) {
      req.tenantId = req.user.tenantId;
    }

    next();
  } catch (err) {
    console.error('Auth error:', err.message);
    res.status(401).json({ error: 'Token is not valid' });
  }
};