/**
 * One-time repair for stock lots whose freight_cost/import_charges (per-
 * receipt charges, sql/patch_inv_stock_lots_receipt_charges.sql) are saved
 * but whose unit_cost was never recalculated to include them.
 *
 * GET /purchases/:id/receipts reads unit_cost straight off the lot row — it
 * is computed ONCE, at receive time (or whenever that receipt is next edited
 * via PATCH /purchases/:id/receipts/:lotId), not live from freight_cost/
 * import_charges on every page load (see receiptLotCost() and mapReceipt()
 * in src/routes/inventory.js). So any lot received (or last edited) before
 * the corrected formula was deployed is stuck showing a subtotal that
 * silently excludes its own freight/import, even though those values are
 * sitting right there in freight_cost/import_charges, visible in the UI.
 *
 * This recomputes, for every lot that has freight_cost or import_charges
 * set, the same formula receiptLotCost() uses for a brand-new receipt:
 *   unit_cost = original_unit_cost × exchange_rate + (freight_cost + import_charges) / quantity_received
 * using the lot's OWN original_unit_cost/exchange_rate snapshot (falling
 * back to the PO line's current unit_cost only for lots that predate the
 * exchange-rate feature entirely, i.e. original_unit_cost is null) — never
 * the PO line's current price, so this never re-prices a lot just because
 * someone edited the PO afterward.
 *
 * Idempotent / safe to re-run: it always recomputes from the stored
 * freight_cost/import_charges/original_unit_cost/exchange_rate and only
 * writes when the result actually differs from the current unit_cost
 * (beyond float rounding) — so lots already correct (created or edited
 * after the fix shipped) are left untouched, and running this twice is a
 * no-op the second time.
 *
 * Dry run by default — prints what it WOULD change and writes nothing.
 * Pass --apply to actually write.
 *
 * Usage (run from the backend folder):
 *   node scripts/backfillReceiptChargeUnitCost.js <company-slug>           (dry run)
 *   node scripts/backfillReceiptChargeUnitCost.js <company-slug> --apply   (writes changes)
 */
require('dotenv').config();
const coreDb = require('../src/db/core');
const { getTenantDbByName } = require('../src/db/tenantConnections');
const { recomputeItemStock } = require('../src/utils/stockLots');

const EPSILON = 0.005; // smaller than a paisa — floating-point noise only

async function run() {
  const slug = process.argv[2];
  const apply = process.argv.includes('--apply');
  if (!slug) {
    console.error('Usage: node scripts/backfillReceiptChargeUnitCost.js <company-slug> [--apply]');
    process.exit(1);
  }

  const company = await coreDb('companies').where({ slug }).first();
  if (!company) {
    console.error(`No company found for slug "${slug}".`);
    process.exit(1);
  }
  const db = getTenantDbByName(company.db_name);

  const hasChargeColumns = await db.schema.hasColumn('inv_stock_lots', 'freight_cost');
  if (!hasChargeColumns) {
    console.log(`[${slug}] inv_stock_lots has no freight_cost column yet — nothing to backfill (run sql/patch_inv_stock_lots_receipt_charges.sql first if this company needs it).`);
    process.exit(0);
  }

  const lots = await db('inv_stock_lots as l')
    .leftJoin('inv_purchase_items as pi', 'pi.id', 'l.purchase_item_id')
    .where((qb) => qb.whereNotNull('l.freight_cost').orWhereNotNull('l.import_charges'))
    .select(
      'l.id', 'l.item_id', 'l.lot_ref', 'l.quantity_received',
      'l.unit_cost', 'l.exchange_rate', 'l.original_unit_cost',
      'l.freight_cost', 'l.import_charges',
      'pi.unit_cost as line_unit_cost',
    );

  if (!lots.length) {
    console.log(`[${slug}] No lots with their own freight_cost/import_charges found — nothing to backfill.`);
    process.exit(0);
  }

  console.log(`[${slug}] ${apply ? 'APPLY MODE - this will write changes.' : 'DRY RUN - no changes will be written. Re-run with --apply to actually fix.'}`);
  console.log('');

  let anyErrors = false;
  let changed = 0;
  const touchedItemIds = new Set();

  for (const lot of lots) {
    const qty = Number(lot.quantity_received);
    if (!(qty > 0)) {
      anyErrors = true;
      console.log(`lot ${lot.lot_ref || lot.id}: quantity_received is ${lot.quantity_received} — skipped, can't divide charges across it.`);
      continue;
    }
    const original = lot.original_unit_cost != null ? Number(lot.original_unit_cost) : Number(lot.line_unit_cost || 0);
    const rate = lot.exchange_rate != null ? Number(lot.exchange_rate) : 1;
    const ownCharges = (Number(lot.freight_cost || 0) + Number(lot.import_charges || 0)) / qty;
    const expected = original * rate + ownCharges;
    const current = Number(lot.unit_cost || 0);

    if (Math.abs(expected - current) <= EPSILON) continue; // already correct

    changed += 1;
    console.log(`lot ${lot.lot_ref || lot.id} (qty ${qty}, freight ${lot.freight_cost || 0}, import ${lot.import_charges || 0}):`);
    console.log(`  current unit_cost:  ${current}`);
    console.log(`  expected unit_cost: ${expected}  (= ${original} × ${rate} + ${ownCharges.toFixed(4)})`);

    if (apply) {
      try {
        await db('inv_stock_lots').where({ id: lot.id }).update({ unit_cost: expected });
        touchedItemIds.add(lot.item_id);
        console.log('  APPLIED');
      } catch (e) {
        anyErrors = true;
        console.log(`  FAILED: ${e.message}`);
      }
    }
    console.log('');
  }

  if (apply && touchedItemIds.size) {
    for (const itemId of touchedItemIds) {
      await recomputeItemStock(db, itemId);
    }
    console.log(`Recomputed stock/avg_cost for ${touchedItemIds.size} item(s).`);
  }

  console.log(`${changed} lot(s) ${apply ? 'updated' : 'would be updated'} out of ${lots.length} with their own freight/import charges.`);
  console.log(apply ? 'Backfill complete.' : 'Dry run complete - review the numbers above, then re-run with --apply.');
  process.exit(anyErrors ? 1 : 0);
}

run().catch((e) => { console.error('Backfill script failed:', e); process.exit(1); });
