/**
 * DINEVIQ FINANCIAL & TELEMETRY METRICS ENGINE (Backend CommonJS)
 * Single Source of Truth for Financials, Taxes, Tenders, and Order Analytics
 * Guaranteed Mathematical Invariants across all Dashboards & DB Pipelines
 */

function isOrderPaid(order) {
  if (!order) return false;
  const payStatus = String(order.paymentStatus || '').toLowerCase().trim();
  if (payStatus === 'paid' || order.isPaid === true) return true;
  if (order.status === 'completed' && !['pending', 'unpaid', 'failed'].includes(payStatus)) {
    return true;
  }
  return false;
}

function isOrderCancelled(order) {
  if (!order) return false;
  const status = String(order.status || '').toLowerCase().trim();
  return status === 'cancelled' || status === 'voided';
}

function isOrderActive(order) {
  if (!order) return false;
  return !isOrderCancelled(order) && !isOrderPaid(order);
}

function getOrderEffectiveAmount(order) {
  if (!order) return 0;
  const discount = Number(order.discountAmount) || 0;
  const rawBase =
    (typeof order.finalAmount === 'number' && !isNaN(order.finalAmount)) ? order.finalAmount :
    (typeof order.total === 'number' && !isNaN(order.total)) ? order.total :
    (typeof order.totalAmount === 'number' && !isNaN(order.totalAmount)) ? order.totalAmount :
    (typeof order.subTotal === 'number' && !isNaN(order.subTotal)) ? order.subTotal : 0;

  if (discount > 0) {
    const expectedAfterDiscount = Math.max(0, rawBase - discount);
    if (
      typeof order.settledAmount === 'number' &&
      !isNaN(order.settledAmount) &&
      order.settledAmount >= 0 &&
      order.settledAmount <= expectedAfterDiscount + 1
    ) {
      return order.settledAmount;
    }
    return expectedAfterDiscount;
  }

  if (typeof order.settledAmount === 'number' && !isNaN(order.settledAmount) && order.settledAmount > 0) {
    return order.settledAmount;
  }
  return rawBase;
}

function computeFinancialTelemetry(orders = [], settings = {}) {
  const allOrders = Array.isArray(orders) ? orders : [];

  const completedOrders = [];
  const activeOrders = [];
  const cancelledOrders = [];
  const otherOrders = [];

  for (const o of allOrders) {
    if (isOrderCancelled(o)) {
      cancelledOrders.push(o);
    } else if (isOrderPaid(o)) {
      completedOrders.push(o);
    } else if (isOrderActive(o)) {
      activeOrders.push(o);
    } else {
      otherOrders.push(o);
    }
  }

  const totalRegisteredCount = completedOrders.length + activeOrders.length + cancelledOrders.length + otherOrders.length;
  const validOrdersCount = completedOrders.length + activeOrders.length;

  const grossSales = completedOrders.reduce((sum, o) => sum + getOrderEffectiveAmount(o), 0);
  const activePipelineSales = activeOrders.reduce((sum, o) => sum + getOrderEffectiveAmount(o), 0);
  const cancelledLossValue = cancelledOrders.reduce((sum, o) => sum + getOrderEffectiveAmount(o), 0);

  const actualOrderTax = completedOrders.reduce((sum, o) => sum + Math.max(0, Number(o.taxAmount) || 0), 0);
  const rawRate = settings?.gstRate ?? settings?.taxRate ?? settings?.taxPercentage;
  const explicitTaxEnabled = settings?.enableTax === true || settings?.gstEnabled === true || settings?.enableGst === true;
  const gstRate = (rawRate !== undefined && rawRate !== null) ? Number(rawRate) : 0;
  const isTaxEnabled = actualOrderTax > 0 || (explicitTaxEnabled && gstRate > 0);
  const isInclusive = settings?.taxType === 'exclusive' ? false : true;

  let taxAmount = 0;
  let netSales = grossSales;

  if (actualOrderTax > 0) {
    taxAmount = Math.round(actualOrderTax);
    netSales = Math.max(0, grossSales - taxAmount);
  } else if (isTaxEnabled && grossSales > 0 && gstRate > 0) {
    if (isInclusive) {
      taxAmount = Math.round(grossSales * (gstRate / (100 + gstRate)));
      netSales = grossSales - taxAmount;
    } else {
      taxAmount = Math.round(grossSales * (gstRate / 100));
      netSales = grossSales;
    }
  }

  const avgTicket = completedOrders.length > 0 ? Math.round(grossSales / completedOrders.length) : 0;
  const marginPercent = Number(settings?.marginPercent ?? 40);
  const estMargin = Math.round((netSales * marginPercent) / 100);

  let cash = 0;
  let upi = 0;
  let card = 0;
  let khata = 0;
  let unclassified = 0;

  for (const o of completedOrders) {
    const amt = getOrderEffectiveAmount(o);
    const pm = String(o.paymentMethod || o.tender || o.paymentMode || '').trim().toLowerCase();

    if (pm.includes('cash')) {
      cash += amt;
    } else if (pm.includes('upi') || pm.includes('qr') || pm.includes('gpay') || pm.includes('phonepe') || pm.includes('paytm')) {
      upi += amt;
    } else if (pm.includes('card') || pm.includes('pos') || pm.includes('debit') || pm.includes('credit')) {
      card += amt;
    } else if (pm.includes('khata') || pm.includes('borrow') || pm.includes('udhar') || pm.includes('credit_ledger')) {
      khata += amt;
    } else {
      if (pm) {
        upi += amt;
      } else {
        unclassified += amt;
      }
    }
  }

  if (unclassified > 0) {
    upi += unclassified;
    unclassified = 0;
  }

  const tendersSum = cash + upi + card + khata;

  return {
    totalRegisteredCount,
    totalOrdersCount: totalRegisteredCount,
    validOrdersCount,
    completedOrders,
    activeOrders,
    cancelledOrders,
    otherOrders,
    completedCount: completedOrders.length,
    activeCount: activeOrders.length,
    cancelledCount: cancelledOrders.length,
    otherCount: otherOrders.length,

    grossSales,
    netSales,
    taxAmount,
    gstRate,
    isTaxEnabled,
    isInclusive,
    activePipelineSales,
    cancelledLossValue,
    avgTicket,
    estMargin,
    marginPercent,

    tenders: {
      cash,
      upi,
      card,
      khata,
      total: tendersSum
    }
  };
}

module.exports = {
  isOrderPaid,
  isOrderCancelled,
  isOrderActive,
  getOrderEffectiveAmount,
  computeFinancialTelemetry
};
