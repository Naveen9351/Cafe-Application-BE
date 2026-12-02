const mongoose = require('mongoose');

let cachedSupportsTransactions = null;

/**
 * Executes `work(session)` inside a MongoDB multi-document transaction when supported
 * (Replica Set / Atlas). On standalone local MongoDB instances where transactions are
 * unsupported, falls back cleanly to running `work(null)` without crashing.
 */
async function withOptionalTransaction(work) {
  if (cachedSupportsTransactions === false) {
    return work(null);
  }

  let session = null;
  try {
    session = await mongoose.startSession();
    session.startTransaction();
    const result = await work(session);
    await session.commitTransaction();
    cachedSupportsTransactions = true;
    return result;
  } catch (err) {
    if (session && session.inTransaction()) {
      try {
        await session.abortTransaction();
      } catch (_) {}
    }

    const msg = String(err?.message || '');
    const isUnsupportedTx =
      err?.code === 20 ||
      msg.includes('Transaction numbers are only allowed on a replica set') ||
      msg.includes('does not support transactions');

    if (isUnsupportedTx) {
      cachedSupportsTransactions = false;
      return work(null);
    }
    throw err;
  } finally {
    if (session) {
      session.endSession();
    }
  }
}

module.exports = { withOptionalTransaction };
