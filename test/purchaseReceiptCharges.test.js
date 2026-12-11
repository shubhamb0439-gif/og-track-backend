const { test } = require('node:test');
const assert = require('node:assert/strict');
const { landedUnitCostInPoCurrency, receiptLotCost, parseChargeAmount } = require('../src/routes/inventory');

// Regression coverage for moving freight/import charges from the PO line
// (spread over the FULL ordered quantity) to being entered per receipt
// (spread over only the quantity actually received in that call) — see
// sql/patch_inv_stock_lots_receipt_charges.sql and the PATCH
// /purchases/:id/receipts/:lotId edit endpoint in src/routes/inventory.js.
//
// Per-receipt freight/import are always entered directly in INR and are
// NEVER multiplied by the exchange rate — only the unit price itself
// converts. The PO line's own (legacy) freight_cost/import_charges, set at
// PO creation time, are genuinely in the PO's currency and still convert
// along with the unit price, exactly as before.

test('landedUnitCostInPoCurrency falls back to the PO line\'s amortized share when no receipt charges are given', () => {
  const line = { unit_cost: 10, quantity_ordered: 20, freight_cost: 100, import_charges: 100 };
  // (10*20 + 100 + 100) / 20 = 20
  assert.equal(landedUnitCostInPoCurrency(line), 20);
});

test('landedUnitCostInPoCurrency returns just the unit price when receipt charges are given (they\'re INR, not PO currency)', () => {
  const line = { unit_cost: 10, quantity_ordered: 20, freight_cost: 999, import_charges: 999 }; // ignored once receiptCharges is given
  assert.equal(landedUnitCostInPoCurrency(line, { qty: 10, freightCost: 50, importCharges: 50 }), 10);
});

test('receiptLotCost adds this receipt\'s own freight/import directly in INR, without converting them by the rate', () => {
  const purchase = { currency: 'USD' };
  const line = { unit_cost: 10, quantity_ordered: 20, freight_cost: 0, import_charges: 0 };
  // unit price (10) × rate (85) = 850, plus (freight 50 + import 50) / 10 units = 10/unit, unconverted -> 860
  const result = receiptLotCost(purchase, line, 85, true, { qty: 10, freightCost: 50, importCharges: 50 });
  assert.equal(result.unitCost, 860);
  assert.equal(result.originalUnitCost, 10); // PO-currency unit price only, charges excluded
  assert.equal(result.exchangeRate, 85);
  assert.equal(result.freightCost, 50); // stored exactly as entered
  assert.equal(result.importCharges, 50);
});

test('a second batch of the same line, on a different invoice with different charges, prices independently', () => {
  const purchase = { currency: 'INR' };
  const line = { unit_cost: 10, quantity_ordered: 20, freight_cost: 0, import_charges: 0 };
  // First 10 units: unit price 10 + (freight 50 + import 50)/10 = 10 + 10 = 20/unit
  const first = receiptLotCost(purchase, line, 1, false, { qty: 10, freightCost: 50, importCharges: 50 });
  assert.equal(first.unitCost, 20);
  // Later 10 units, a cheaper invoice: 10 + (freight 20 + import 0)/10 = 10 + 2 = 12/unit
  const second = receiptLotCost(purchase, line, 1, false, { qty: 10, freightCost: 20, importCharges: 0 });
  assert.equal(second.unitCost, 12);
});

test('receiptLotCost omits freightCost/importCharges entirely when no receipt charges were given (old behavior)', () => {
  const purchase = { currency: 'INR' };
  const line = { unit_cost: 10, quantity_ordered: 20, freight_cost: 100, import_charges: 0 };
  const result = receiptLotCost(purchase, line, 1, false, null);
  assert.equal('freightCost' in result, false);
  assert.equal('importCharges' in result, false);
});

test('parseChargeAmount accepts 0, rejects negatives, and treats empty/undefined as "not given"', () => {
  assert.deepEqual(parseChargeAmount(0, 'Freight charges'), { value: 0 });
  assert.deepEqual(parseChargeAmount(150.456, 'Freight charges'), { value: 150.46 });
  assert.deepEqual(parseChargeAmount(undefined, 'Freight charges'), { value: null });
  assert.deepEqual(parseChargeAmount('', 'Freight charges'), { value: null });
  assert.equal(parseChargeAmount(-5, 'Freight charges').error, 'Freight charges must be 0 or more.');
  assert.equal(parseChargeAmount('abc', 'Freight charges').error, 'Freight charges must be 0 or more.');
});
