/**
 * Unit conversion helpers for Dineviq Inventory & Dual-Unit Engine.
 * Base units are strictly ['ml', 'g', 'pcs'].
 * Purchase units may be ['Ltr', 'Kg', 'Box', 'Tray', 'Crate', 'Packet', 'Tin', 'pcs', 'ml', 'g'].
 */

const DEFAULT_CONVERSION_FACTORS = {
  Ltr: 1000,
  Kg: 1000,
  ml: 1,
  g: 1,
  pcs: 1,
  Box: 1,
  Tray: 1,
  Crate: 1,
  Packet: 1,
  Tin: 1
};

const UNIT_ALIASES = {
  l: 'Ltr',
  ltr: 'Ltr',
  litre: 'Ltr',
  litres: 'Ltr',
  liter: 'Ltr',
  liters: 'Ltr',
  kg: 'Kg',
  kilogram: 'Kg',
  kilograms: 'Kg',
  kilo: 'Kg',
  g: 'g',
  gm: 'g',
  gms: 'g',
  gram: 'g',
  grams: 'g',
  ml: 'ml',
  milliliter: 'ml',
  pc: 'pcs',
  pcs: 'pcs',
  piece: 'pcs',
  pieces: 'pcs',
  can: 'pcs',
  cans: 'pcs',
  bottle: 'pcs',
  bottles: 'pcs',
  box: 'Box',
  boxes: 'Box',
  tray: 'Tray',
  trays: 'Tray',
  crate: 'Crate',
  crates: 'Crate',
  pkt: 'Packet',
  pkts: 'Packet',
  packet: 'Packet',
  packets: 'Packet',
  tin: 'Tin',
  tins: 'Tin'
};

/**
 * Normalize loose unit strings (e.g. "kg", "Pkt", "ltr") into canonical schema enum values.
 */
function normalizeUnit(rawUnit, fallback = 'pcs') {
  if (!rawUnit) return fallback;
  const key = String(rawUnit).trim().toLowerCase();
  return UNIT_ALIASES[key] || fallback;
}

/**
 * Resolve conversion factor to baseUnit for a given purchase unit & item config.
 */
function resolveConversionFactor(purchaseUnit, itemConversionFactor) {
  const num = Number(itemConversionFactor);
  if (Number.isFinite(num) && num > 0) return num;
  return DEFAULT_CONVERSION_FACTORS[purchaseUnit] || 1;
}

/**
 * Convert purchase quantity to base unit quantity (rounded to 4 decimals to prevent float drift).
 */
function toBaseUnit(purchaseQty, conversionFactor = 1) {
  const qty = Number(purchaseQty) || 0;
  const factor = Number(conversionFactor) > 0 ? Number(conversionFactor) : 1;
  return Math.round(qty * factor * 10000) / 10000;
}

/**
 * Format base stock into human-readable dual-unit display string.
 * Example: (22400, 'ml', 'Ltr', 1000) -> { primary: '22.4 Ltr', secondary: '22,400 ml', ratioPct }
 */
function formatDualUnit(baseQty, baseUnit, purchaseUnit, conversionFactor = 1) {
  const qty = Math.max(0, Number(baseQty) || 0);
  const factor = Number(conversionFactor) > 0 ? Number(conversionFactor) : 1;
  const converted = Math.round((qty / factor) * 100) / 100;
  return {
    purchaseQty: converted,
    purchaseLabel: `${converted} ${purchaseUnit}`,
    baseQty: Math.round(qty * 100) / 100,
    baseLabel: `${Math.round(qty).toLocaleString('en-IN')} ${baseUnit}`
  };
}

/**
 * Round currency cleanly to 2 decimal places.
 */
function roundCurrency(val) {
  return Math.round((Number(val) || 0) * 100) / 100;
}

module.exports = {
  DEFAULT_CONVERSION_FACTORS,
  normalizeUnit,
  resolveConversionFactor,
  toBaseUnit,
  formatDualUnit,
  roundCurrency
};
