const { test } = require('node:test');
const assert = require('node:assert/strict');
const { applyDeliveryStockEffect } = require('../src/utils/deliveryStock');

// Regression coverage for the "delivering a sale never actually reduced the
// finished-good's stock lots" bug: PATCH /deliveries/:id used to
// decrement/increment inv_items.stock directly instead of touching
// inv_stock_lots.quantity_remaining, so a later recomputeItemStock call for
// that same product (e.g. editing/reversing ANY assembly of it) silently
// added every already-delivered unit back into stock. These tests exercise
// applyDeliveryStockEffect against a small in-memory fake knex, using the
// REAL consumeStockFIFO/recomputeItemStock/createLot from stockLots.js (not
// mocked) so the integration between the two is actually checked.

// Minimal in-memory relational fake, shared across tables so a write from
// one query is visible to the next — real transactions aren't needed here
// since these tests only check the resulting data, not isolation/rollback.
function makeFakeDb(seed) {
  const tables = {};
  for (const [name, rows] of Object.entries(seed)) tables[name] = rows.map((r) => ({ ...r }));

  function matches(row, col, op, val) {
    const v = row[col];
    if (op === '>') return Number(v) > Number(val);
    if (op === '<') return Number(v) < Number(val);
    return v === val;
  }

  return function db(table) {
    if (!tables[table]) tables[table] = [];
    let filtered = tables[table].slice();
    const builder = {
      where(a, b, c) {
        if (typeof a === 'object') {
          filtered = filtered.filter((r) => Object.entries(a).every(([k, v]) => r[k] === v));
        } else if (c === undefined) {
          filtered = filtered.filter((r) => r[a] === b);
        } else {
          filtered = filtered.filter((r) => matches(r, a, b, c));
        }
        return builder;
      },
      andWhere(a, b, c) { return builder.where(a, b, c); },
      whereIn(col, vals) { filtered = filtered.filter((r) => vals.includes(r[col])); return builder; },
      orderBy() { return builder; },
      select() { return builder; },
      first() { return Promise.resolve(filtered[0]); },
      async update(patch) {
        for (const r of filtered) Object.assign(r, patch);
        return filtered.length;
      },
      async insert(row) {
        tables[table].push({ ...row });
        return [row.id];
      },
      then(resolve, reject) { return Promise.resolve(filtered).then(resolve, reject); },
    };
    return builder;
  };
}

test('delivering decrements the unit\'s own output lot and recomputes stock', async () => {
  const db = makeFakeDb({
    inv_items: [{ id: 'item1', stock: 3, avg_cost: 100 }],
    inv_stock_lots: [{ id: 'lot1', item_id: 'item1', quantity_remaining: 3, quantity_received: 3, unit_cost: 100 }],
    mfg_assembly_units: [{ id: 'unit1', output_lot_id: 'lot1' }],
    sale_items: [{ id: 'si1', sale_id: 'sale1', assembly_unit_id: 'unit1', item_id: 'item1', quantity: 1 }],
  });

  await applyDeliveryStockEffect(db, 'sale1', true);

  const lot = await db('inv_stock_lots').where({ id: 'lot1' }).first();
  const item = await db('inv_items').where({ id: 'item1' }).first();
  assert.equal(lot.quantity_remaining, 2);
  assert.equal(item.stock, 2);
  assert.equal(item.avg_cost, 100);
});

test('un-delivering restores the exact same lot it came from', async () => {
  const db = makeFakeDb({
    inv_items: [{ id: 'item1', stock: 2, avg_cost: 100 }],
    inv_stock_lots: [{ id: 'lot1', item_id: 'item1', quantity_remaining: 2, quantity_received: 3, unit_cost: 100 }],
    mfg_assembly_units: [{ id: 'unit1', output_lot_id: 'lot1' }],
    sale_items: [{ id: 'si1', sale_id: 'sale1', assembly_unit_id: 'unit1', item_id: 'item1', quantity: 1 }],
  });

  await applyDeliveryStockEffect(db, 'sale1', false);

  const lot = await db('inv_stock_lots').where({ id: 'lot1' }).first();
  const item = await db('inv_items').where({ id: 'item1' }).first();
  assert.equal(lot.quantity_remaining, 3);
  assert.equal(item.stock, 3);
});

test('a sale with units from two different lots/items updates each independently', async () => {
  const db = makeFakeDb({
    inv_items: [
      { id: 'itemA', stock: 5, avg_cost: 50 },
      { id: 'itemB', stock: 2, avg_cost: 20 },
    ],
    inv_stock_lots: [
      { id: 'lotA', item_id: 'itemA', quantity_remaining: 5, quantity_received: 5, unit_cost: 50 },
      { id: 'lotB', item_id: 'itemB', quantity_remaining: 2, quantity_received: 2, unit_cost: 20 },
    ],
    mfg_assembly_units: [
      { id: 'unitA', output_lot_id: 'lotA' },
      { id: 'unitB', output_lot_id: 'lotB' },
    ],
    sale_items: [
      { id: 'si1', sale_id: 'sale1', assembly_unit_id: 'unitA', item_id: 'itemA', quantity: 1 },
      { id: 'si2', sale_id: 'sale1', assembly_unit_id: 'unitB', item_id: 'itemB', quantity: 1 },
    ],
  });

  await applyDeliveryStockEffect(db, 'sale1', true);

  assert.equal((await db('inv_stock_lots').where({ id: 'lotA' }).first()).quantity_remaining, 4);
  assert.equal((await db('inv_stock_lots').where({ id: 'lotB' }).first()).quantity_remaining, 1);
  assert.equal((await db('inv_items').where({ id: 'itemA' }).first()).stock, 4);
  assert.equal((await db('inv_items').where({ id: 'itemB' }).first()).stock, 1);
});

test('fallback: delivering a sale item with no resolvable unit/lot consumes FIFO instead of crashing', async () => {
  const db = makeFakeDb({
    inv_items: [{ id: 'item1', stock: 5, avg_cost: 0 }],
    inv_stock_lots: [
      { id: 'lotOld', item_id: 'item1', quantity_remaining: 2, quantity_received: 2, unit_cost: 10, received_date: '2026-01-01' },
      { id: 'lotNew', item_id: 'item1', quantity_remaining: 3, quantity_received: 3, unit_cost: 20, received_date: '2026-02-01' },
    ],
    mfg_assembly_units: [],
    // assembly_unit_id doesn't resolve to any unit — the defensive fallback path.
    sale_items: [{ id: 'si1', sale_id: 'sale1', assembly_unit_id: 'unit_missing', item_id: 'item1', quantity: 3 }],
  });

  await applyDeliveryStockEffect(db, 'sale1', true);

  assert.equal((await db('inv_stock_lots').where({ id: 'lotOld' }).first()).quantity_remaining, 0);
  assert.equal((await db('inv_stock_lots').where({ id: 'lotNew' }).first()).quantity_remaining, 2);
  const item = await db('inv_items').where({ id: 'item1' }).first();
  assert.equal(item.stock, 2);
  assert.equal(item.avg_cost, 20);
});

test('fallback: un-delivering with no resolvable unit/lot adds a manual lot back instead of writing stock directly', async () => {
  const db = makeFakeDb({
    inv_items: [{ id: 'item1', stock: 2, avg_cost: 20 }],
    inv_stock_lots: [{ id: 'lotNew', item_id: 'item1', quantity_remaining: 2, quantity_received: 3, unit_cost: 20 }],
    mfg_assembly_units: [],
    sale_items: [{ id: 'si1', sale_id: 'sale1', assembly_unit_id: 'unit_missing', item_id: 'item1', quantity: 3 }],
  });

  await applyDeliveryStockEffect(db, 'sale1', false);

  const lots = await db('inv_stock_lots').where({ item_id: 'item1' });
  const manualLot = lots.find((l) => l.source === 'manual');
  assert.ok(manualLot, 'expected a new manual lot to have been created');
  assert.equal(manualLot.quantity_remaining, 3);
  const item = await db('inv_items').where({ id: 'item1' }).first();
  assert.equal(item.stock, 5);
});

test('delivering never drives a lot\'s remaining quantity below zero even if data was already inconsistent', async () => {
  const db = makeFakeDb({
    inv_items: [{ id: 'item1', stock: 0.5, avg_cost: 10 }],
    inv_stock_lots: [{ id: 'lot1', item_id: 'item1', quantity_remaining: 0.5, quantity_received: 1, unit_cost: 10 }],
    mfg_assembly_units: [{ id: 'unit1', output_lot_id: 'lot1' }],
    sale_items: [{ id: 'si1', sale_id: 'sale1', assembly_unit_id: 'unit1', item_id: 'item1', quantity: 1 }],
  });

  await applyDeliveryStockEffect(db, 'sale1', true);

  const lot = await db('inv_stock_lots').where({ id: 'lot1' }).first();
  assert.equal(lot.quantity_remaining, 0);
});

test('a sale with no items is a no-op', async () => {
  const db = makeFakeDb({ inv_items: [], inv_stock_lots: [], mfg_assembly_units: [], sale_items: [] });
  await applyDeliveryStockEffect(db, 'sale_nonexistent', true); // must not throw
});
