const { consumeStockFIFO, recomputeItemStock, createLot } = require('./stockLots');

/**
 * Moves a sale's assembly-unit stock in or out of its lots, in lockstep with
 * its delivery's `delivered` flag — the fix for the bug where delivering/
 * un-delivering used to decrement/increment inv_items.stock directly,
 * bypassing inv_stock_lots.quantity_remaining (the actual source of truth —
 * see stockLots.js's own doc comment). That drift was invisible until
 * something else called recomputeItemStock for the same finished good (e.g.
 * editing/reversing ANY assembly of it), which recalculates stock purely
 * from the lots and silently added every already-delivered unit back in.
 *
 * sale_items.assembly_unit_id is NOT NULL + UNIQUE in this schema, so every
 * sale line always resolves to exactly one unit and exactly one lot (that
 * unit's output_lot_id) — making this fully and precisely reversible with NO
 * separate consumption ledger: un-delivering just restores the same
 * quantity to the exact same lot it was taken from.
 */
async function applyDeliveryStockEffect(trx, saleId, delivered) {
  const saleItems = await trx('sale_items').where({ sale_id: saleId });
  if (!saleItems.length) return;
  const unitIds = saleItems.map((i) => i.assembly_unit_id).filter(Boolean);
  const units = unitIds.length ? await trx('mfg_assembly_units').whereIn('id', unitIds) : [];
  const unitById = new Map(units.map((u) => [u.id, u]));
  const touchedItemIds = new Set();

  for (const item of saleItems) {
    const qty = Number(item.quantity) || 0;
    if (qty <= 0) continue;
    const unit = unitById.get(item.assembly_unit_id);
    const lot = unit?.output_lot_id ? await trx('inv_stock_lots').where({ id: unit.output_lot_id }).first() : null;
    if (lot) {
      const next = Number(lot.quantity_remaining) + (delivered ? -qty : qty);
      await trx('inv_stock_lots').where({ id: lot.id }).update({ quantity_remaining: Math.max(0, next) });
      touchedItemIds.add(lot.item_id);
    } else {
      // Defensive fallback for a sale_items row with no resolvable unit/lot
      // — shouldn't happen given the NOT NULL/UNIQUE constraint above, but
      // guards against a weird legacy row rather than crashing the whole
      // delivery. Delivering consumes FIFO from whatever stock exists;
      // un-delivering can't un-consume specific lots that were never
      // recorded, so it adds the quantity back as a fresh lot (same
      // 'manual' source every other hand-adjustment in this app uses)
      // instead of writing inv_items.stock directly — stock stays
      // lot-derived everywhere, with no exception.
      if (delivered) {
        await consumeStockFIFO(trx, item.item_id, qty);
      } else {
        const current = await trx('inv_items').where({ id: item.item_id }).first();
        await createLot(trx, {
          itemId: item.item_id, quantity: qty, unitCost: Number(current?.avg_cost || 0),
          source: 'manual', notes: 'Restored: delivery undone (sale item had no recorded output lot)',
        });
      }
      touchedItemIds.add(item.item_id);
    }
  }
  for (const itemId of touchedItemIds) await recomputeItemStock(trx, itemId);
}

module.exports = { applyDeliveryStockEffect };
