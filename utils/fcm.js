const { initializeApp, getApps, cert } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');
const User = require('../models/User');

if (
  !getApps().length &&
  process.env.FIREBASE_PROJECT_ID &&
  process.env.FIREBASE_CLIENT_EMAIL &&
  process.env.FIREBASE_PRIVATE_KEY
) {
  try {
    initializeApp({
      credential: cert({
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
      }),
    });
  } catch (err) {
    console.error('Firebase Admin initialization error:', err.message);
  }
}

/**
 * Send a high-priority FCM push notification for a newly created order
 * to all staff/admin devices registered under the tenant, and clean up
 * any stale/unregistered tokens from the database.
 */
async function sendNewOrderNotification(tenantId, order) {
  try {
    if (!getApps().length || !tenantId || !order) {
      return;
    }

    const users = await User.find({
      tenantId,
      fcmTokens: { $exists: true, $not: { $size: 0 } },
    })
      .select('fcmTokens')
      .lean();

    const tokens = [
      ...new Set(
        users.flatMap((u) => (Array.isArray(u.fcmTokens) ? u.fcmTokens : [])).filter(Boolean)
      ),
    ];

    if (!tokens.length) {
      return;
    }

    const response = await getMessaging().sendEachForMulticast({
      tokens,
      notification: {
        title: `New Order • ${order.tableNumber ? 'Table ' + order.tableNumber : order.orderType}`,
        body: `${order.customerDetails?.name || 'Guest'} • ₹${order.total || 0}`,
      },
      data: {
        type: 'new_order',
        orderId: String(order._id),
        tableNumber: String(order.tableNumber || ''),
      },
      android: {
        priority: 'high',
        notification: {
          channelId: 'dineviq_live_orders',
          sound: 'default',
        },
      },
    });

    if (response.failureCount > 0) {
      const staleTokens = [];
      response.responses.forEach((resp, idx) => {
        const code = resp.error?.code;
        if (
          !resp.success &&
          (code === 'messaging/registration-token-not-registered' ||
            code === 'messaging/invalid-registration-token')
        ) {
          staleTokens.push(tokens[idx]);
        }
      });

      if (staleTokens.length > 0) {
        await User.updateMany(
          { tenantId, fcmTokens: { $in: staleTokens } },
          { $pull: { fcmTokens: { $in: staleTokens } } }
        );
      }
    }
  } catch (err) {
    console.error('FCM sendNewOrderNotification error:', err.message);
  }
}

module.exports = {
  sendNewOrderNotification,
};
