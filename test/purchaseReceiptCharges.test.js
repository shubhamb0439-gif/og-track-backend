const { test } = require('node:test');
const assert = require('node:assert/strict');
const { landedUnitCostInPoCurrency, receiptLotCost, parseChargeAmount } = require('../src/routes/inventory');

// Regression coverage for moving freight/import charges from the PO line
// (spread over the FULL ordered quantity) to being entered per receipt
// (spread over only the quantity actually received in that call) — see
// sql/patch_inv_stock_lots_receipt_charges.sql and the PATCH
// /purchases/:id/receipts/:lotId edit endpoint in src/routes/inventory.js.

test('landedUnitCostInPoCurrency falls back to the PO line\'s amortized share when no receipt charges are given', () => {
  const line = { unit_cost: 10, quantity_ordered: 20, freight_cost: 100, import_charges: 100 };
  // (10*20 + 100 + 100) / 20 = 20
  assert.equal(landedUnitCostInPoCurrency(line), 20);
});

test('landedUnitCostInPoCurrency uses this receipt\'s own charges, divided by the quantity received in THIS call', () => {
  const line = { unit_cost: 10, quantity_ordered: 20, freight_cost: 999, import_charges: 999 }; // ignored once receiptCharges is given
  // Receiving 10 of the 20 against an invoice with freight 50 + import 50 = 100 -> 10/unit on just these 10
  assert.equal(landedUnitCostInPoCurrency(line, { qty: 10, freightCost: 50, importCharges: 50 }), 20);
});

test('a second batch of the same line, on a different invoice with different charges, prices independently', () => {
  const line = { unit_cost: 10, quantity_ordered: 20, freight_cost: 0, import_charges: 0 };
  // First 10 units: freight 50 + import 50 = 100 -> +10/unit
  assert.equal(landedUnitCostInPoCurrency(line, { qty: 10, freightCost: 50, importCharges: 50 }), 20);
  // Later 10 units, a cheaper invoice: freight 20 + import 0 -> +2/unit
  assert.equal(landedUnitCostInPoCurrency(line, { qty: 10, freightCost: 20, importCharges: 0 }), 12);
});

test('receiptLotCost converts freight/import to INR (same as unitCost), keeping the PO-currency originals separately', () => {
  const purchase = { currency: 'USD' };
  const line = { unit_cost: 10, quantity_ordered: 20, freight_cost: 0, import_charges: 0 };
  const result = receiptLotCost(purchase, line, 85, true, { qty: 10, freightCost: 50, importCharges: 50 });
  assert.equal(result.unitCost, 20 * 85); // original (20) × rate (85)
  assert.equal(result.originalUnitCost, 20);
  assert.equal(result.exchangeRate, 85);
  assert.equal(result.freightCost, 50 * 85); // entered in USD, stored in INR
  assert.equal(result.importCharges, 50 * 85);
  assert.equal(result.originalFreightCost, 50); // the USD amount actually entered
  assert.equal(result.originalImportCharges, 50);
});

test('receiptLotCost omits freightCost/importCharges entirely when no receipt charges were given (old behavior)', () => {
  const purchase = { currency: 'INR' };
  const line = { unit_cost: 10, quantity_ordered: 20, freight_cost: 100, import_charges: 0 };
  const result = receiptLotCost(purchase, line, 1, false, null);
  assert.equal('freightCost' in result, false);
  assert.equal('importCharges' in result, false);
  assert.equal('originalFreightCost' in result, false);
  assert.equal('originalImportCharges' in result, false);
});

test('parseChargeAmount accepts 0, rejects negatives, and treats empty/undefined as "not given"', () => {
  assert.deepEqual(parseChargeAmount(0, 'Freight charges'), { value: 0 });
  assert.deepEqual(parseChargeAmount(150.456, 'Freight charges'), { value: 150.46 });
  assert.deepEqual(parseChargeAmount(undefined, 'Freight charges'), { value: null });
  assert.deepEqual(parseChargeAmount('', 'Freight charges'), { value: null });
  assert.equal(parseChargeAmount(-5, 'Freight charges').error, 'Freight charges must be 0 or more.');
  assert.equal(parseChargeAmount('abc', 'Freight charges').error, 'Freight charges must be 0 or more.');
});
