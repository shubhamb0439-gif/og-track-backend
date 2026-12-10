/**
 * One-time repair for the "delivering a sale never actually reduced the
 * finished-good's stock lots" bug (see src/utils/deliveryStock.js's doc
 * comment, and the PATCH /deliveries/:id / DELETE /sales/:id fix in
 * src/routes/sales.js). The old code decremented/incremented
 * inv_items.stock directly instead of touching inv_stock_lots -
 * so every unit ever delivered BEFORE that fix was deployed is still
 * sitting in its stock lots as if it were never delivered. The next
 * recomputeItemStock call for that same finished good (e.g. editing or
 * reversing ANY assembly of it) silently adds all of it back into
 * `stock`, which is the exact symptom reported: a correct-looking number
 * that jumps back up out of nowhere.
 *
 * For every finished-good item with at least one delivered sale, this
 * removes exactly that delivered quantity from the item's stock lots
 * (oldest lot first, via the same consumeStockFIFO every other
 * consumption path uses), then recomputes item.stock/avg_cost from the
 * corrected lots.
 *
 * Dry run by default - prints what it WOULD do and writes nothing. Pass
 * --apply to actually make the change.
 *
 * Idempotent / safe to re-run: after repairing an item, this leaves a
 * marker lot behind (quantity 0, source 'manual', a notes string starting
 * with REPAIR_MARKER below) and skips any item that already has one - so
 * running it twice (the first run died partway, or someone runs it again
 * out of habit) never double-subtracts. Only ever needs to run ONCE, right
 * after the code fix is deployed, for the historical backlog - any
 * delivery marked delivered AFTER that point already correctly touches
 * its lot in real time and needs no repair.
 *
 * Usage (run from the backend folder):
 *   node scripts/repairDeliveredStock.js <company-slug>              (dry run)
 *   node scripts/repairDeliveredStock.js <company-slug> --apply       (writes changes)
 */
require('dotenv').config();
const coreDb = require('../src/db/core');
const { getTenantDbByName } = require('../src/db/tenantConnections');
const { consumeStockFIFO, recomputeItemStock, createLot } = require('../src/utils/stockLots');

// A plain, greppable prefix in `notes` - not a dedicated `source` value,
// because inv_stock_lots.source has a CHECK constraint limited to
// ('purchase','opening_stock','manual','import','assembly'), and this is a
// one-time repair, not a new kind of stock movement.
const REPAIR_MARKER = 'DELIVERED_STOCK_REPAIR:';

async function run() {
  const slug = process.argv[2];
  const apply = process.argv.includes('--apply');
  if (!slug) {
    console.error('Usage: node scripts/repairDeliveredStock.js <company-slug> [--apply]');
    process.exit(1);
  }

  const company = await coreDb('companies').where({ slug }).first();
  if (!company) {
    console.error(`No company found for slug "${slug}".`);
    process.exit(1);
  }
  const db = getTenantDbByName(company.db_name);

  const rows = await db('sale_items as si')
    .join('deliveries as d', 'd.sale_id', 'si.sale_id')
    .where('d.delivered', 1)
    .select('si.item_id', 'si.quantity');

  const deliveredQtyByItem = new Map();
  for (const r of rows) {
    deliveredQtyByItem.set(r.item_id, (deliveredQtyByItem.get(r.item_id) || 0) + Number(r.quantity));
  }

  if (!deliveredQtyByItem.size) {
    console.log(`[${slug}] No delivered sales found - nothing to repair.`);
    process.exit(0);
  }

  console.log(`[${slug}] ${apply ? 'APPLY MODE - this will write changes.' : 'DRY RUN - no changes will be written. Re-run with --apply to actually fix.'}`);
  console.log('');

  let anyErrors = false;
  let totalValueRemoved = 0;
  for (const [itemId, deliveredQty] of deliveredQtyByItem) {
    const item = await db('inv_items').where({ id: itemId }).first();
    const name = item?.name || itemId;

    const alreadyRepaired = await db('inv_stock_lots')
      .where({ item_id: itemId }).andWhere('notes', 'like', `${REPAIR_MARKER}%`).first();
    if (alreadyRepaired) {
      console.log(`${name}: already repaired earlier (skipping) - current stock ${Number(item?.stock || 0)}`);
      console.log('');
      continue;
    }

    const lots = await db('inv_stock_lots').where({ item_id: itemId }).andWhere('quantity_remaining', '>', 0);
    const lotsRemaining = lots.reduce((s, l) => s + Number(l.quantity_remaining), 0);
    const expectedAfter = lotsRemaining - deliveredQty;

    // Simulate the same oldest-lot-first walk consumeStockFIFO will actually
    // do, so the printed value impact is the REAL amount this will remove
    // from "Total Stock Value (at cost)" — not an approximation off the
    // item's single current avg_cost, since each lot it draws from can carry
    // a different unit_cost.
    const sortedLots = lots.slice().sort((a, b) => new Date(a.received_date) - new Date(b.received_date)
      || new Date(a.created_at) - new Date(b.created_at));
    let toTake = deliveredQty;
    let valueImpact = 0;
    for (const lot of sortedLots) {
      if (toTake <= 0) break;
      const take = Math.min(toTake, Number(lot.quantity_remaining));
      valueImpact += take * Number(lot.unit_cost);
      toTake -= take;
    }

    console.log(`${name}:`);
    console.log(`  current stock:          ${Number(item?.stock || 0)}`);
    console.log(`  lots remaining (sum):   ${lotsRemaining}`);
    console.log(`  delivered qty:          ${deliveredQty}`);
    console.log(`  expected after repair:  ${expectedAfter}`);
    console.log(`  value removed (at cost): ${valueImpact.toFixed(2)}`);

    if (expectedAfter < 0) {
      anyErrors = true;
      console.log(`  ERROR: not enough remaining stock to remove ${deliveredQty} - data looks inconsistent for this item. Skipped - look into it before applying.`);
      console.log('');
      continue;
    }
    totalValueRemoved += valueImpact;

    if (apply) {
      try {
        await db.transaction(async (trx) => {
          await consumeStockFIFO(trx, itemId, deliveredQty);
          await recomputeItemStock(trx, itemId);
          await createLot(trx, {
            itemId, quantity: 0, unitCost: 0, source: 'manual',
            notes: `${REPAIR_MARKER} removed ${deliveredQty} delivered-but-never-decremented units on ${new Date().toISOString()}`,
          });
        });
        const after = await db('inv_items').where({ id: itemId }).first();
        console.log(`  APPLIED - stock is now ${Number(after.stock)}`);
      } catch (e) {
        anyErrors = true;
        console.log(`  FAILED: ${e.message}`);
      }
    }
    console.log('');
  }

  console.log(`Total value ${apply ? 'removed' : 'that WOULD be removed'} from "Total Stock Value (at cost)": ${totalValueRemoved.toFixed(2)}`);
  console.log(apply ? 'Repair complete.' : 'Dry run complete - review the numbers above, then re-run with --apply.');
  process.exit(anyErrors ? 1 : 0);
}

run().catch((e) => { console.error('Repair script failed:', e); process.exit(1); });
