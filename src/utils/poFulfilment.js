// Shared fulfilment math for dbo.customer_purchase_orders, used by both
// routes/crm.js (GET endpoints, the one-time recalculation endpoint) and
// routes/sales.js (recomputeCustomerPoStatus, called whenever a sale or its
// delivery changes).
//
// A PO line orders N units of an assembly built from a BOM (bom_id +
// assembly_quantity) — or, for older rows, N units of a plain inventory item
// (item_id + quantity). Either way the line ultimately represents a demand
// for one finished product (mfg_boms.product_item_id has a UNIQUE
// constraint, so a BOM maps to exactly one product). "Sold" and "delivered"
// are read from the real sales linked to the PO (sales.customer_po_id),
// matched back to a line through that same product id — sale_items.item_id
// is always the sold unit's finished-product item (see sales.js' POST /),
// never the BOM id directly, which is why the match goes through the BOM's
// product rather than comparing ids directly.
//
// Assumption, documented rather than engineered around: a PO has at most one
// line per product/BOM. If a PO were ever given two lines for the same
// product, both lines would show that product's full sold/delivered totals
// (not split between them) — the PO-level totals below are still correct
// either way, since they sum once per distinct product, never per line.

function round1(n) {
  return Math.round(n * 10) / 10;
}

// bomId -> product_item_id, for a batch of bom ids (one query, not one per line).
async function getBomProductMap(db, bomIds) {
  if (!bomIds.length) return new Map();
  const rows = await db('mfg_boms').whereIn('id', bomIds).select('id', 'product_item_id');
  return new Map(rows.map((r) => [r.id, r.product_item_id]));
}

// Loads everything needed to compute fulfilment for a batch of PO ids, in a
// small, fixed number of queries regardless of how many POs/lines are passed
// in (never one query per PO or per line):
//   itemsByPo:         Map(poId -> [customer_purchase_order_item rows, each
//                       annotated with resolved product_item_id])
//   productTotalsByPo: Map(poId -> Map(productItemId -> { sold, delivered }))
async function loadPoFulfilmentData(db, poIds) {
  if (!poIds.length) return { itemsByPo: new Map(), productTotalsByPo: new Map() };

  const items = await db('customer_purchase_order_items').whereIn('purchase_order_id', poIds).orderBy('id');
  const bomIds = [...new Set(items.filter((i) => i.bom_id).map((i) => i.bom_id))];
  const bomProductMap = await getBomProductMap(db, bomIds);

  const itemsByPo = new Map();
  for (const it of items) {
    const productItemId = it.bom_id ? (bomProductMap.get(it.bom_id) || null) : (it.item_id || null);
    const annotated = { ...it, product_item_id: productItemId };
    if (!itemsByPo.has(it.purchase_order_id)) itemsByPo.set(it.purchase_order_id, []);
    itemsByPo.get(it.purchase_order_id).push(annotated);
  }

  // One batched join across every sale (+its items) linked to any of these
  // POs. sales.is_delivered is kept in lockstep with its delivery's
  // `delivered` flag (see sales.js' PATCH /deliveries/:id), so this alone is
  // enough to know which sold units have actually been delivered — no need
  // to join the deliveries table separately.
  const rows = await db('sales as s')
    .join('sale_items as si', 'si.sale_id', 's.id')
    .whereIn('s.customer_po_id', poIds)
    .select('s.customer_po_id as po_id', 's.is_delivered', 'si.item_id', 'si.quantity');

  const productTotalsByPo = new Map();
  for (const r of rows) {
    if (!productTotalsByPo.has(r.po_id)) productTotalsByPo.set(r.po_id, new Map());
    const m = productTotalsByPo.get(r.po_id);
    const cur = m.get(r.item_id) || { sold: 0, delivered: 0 };
    cur.sold += Number(r.quantity || 0);
    if (r.is_delivered) cur.delivered += Number(r.quantity || 0);
    m.set(r.item_id, cur);
  }

  return { itemsByPo, productTotalsByPo };
}

// Computes fulfilment for a batch of PO rows (each needs at least `id` and
// `status`). Returns Map(poId -> {
//   fulfilment: { ordered, sold, delivered, remaining, percent, state },
//   itemFulfilment: Map(itemId -> { quantitySold, quantityDelivered, quantityRemaining }),
// }).
//
// `state`: 'open' when nothing's sold yet, 'partial' when some (but not
// every) line is fully sold-and-delivered, 'fulfilled' when EVERY line has
// sold >= ordered AND delivered >= ordered for that line — a closed/
// cancelled PO's state is just its own stored status, unchanged. This same
// per-line "fully sold and delivered" check also decides the stored status
// transition in recomputeCustomerPoStatus below, so the displayed state and
// the stored status can never disagree with each other.
async function computePoFulfilment(db, poRows) {
  const result = new Map();
  if (!poRows.length) return result;

  const poIds = poRows.map((p) => p.id);
  const { itemsByPo, productTotalsByPo } = await loadPoFulfilmentData(db, poIds);

  for (const po of poRows) {
    const items = itemsByPo.get(po.id) || [];
    const productTotals = productTotalsByPo.get(po.id) || new Map();

    let ordered = 0;
    let anySold = false;
    let allLinesFulfilled = true;
    const itemFulfilment = new Map();

    for (const it of items) {
      const lineOrdered = Number(it.bom_id ? it.assembly_quantity : it.quantity) || 0;
      ordered += lineOrdered;
      const totals = (it.product_item_id && productTotals.get(it.product_item_id)) || { sold: 0, delivered: 0 };
      const lineSold = totals.sold;
      const lineDelivered = totals.delivered;
      if (lineSold > 0) anySold = true;
      if (!(lineSold >= lineOrdered && lineDelivered >= lineOrdered)) allLinesFulfilled = false;
      itemFulfilment.set(it.id, {
        quantitySold: lineSold,
        quantityDelivered: lineDelivered,
        quantityRemaining: Math.max(0, lineOrdered - lineSold),
      });
    }

    // Ground-truth PO-level sold/delivered: summed once per distinct
    // product (not per line), so a product that somehow appears on more
    // than one line is never double-counted.
    let sold = 0;
    let delivered = 0;
    for (const t of productTotals.values()) {
      sold += t.sold;
      delivered += t.delivered;
    }

    const remaining = Math.max(0, ordered - sold);
    const percent = ordered > 0 ? Math.min(100, Math.round((sold / ordered) * 100)) : 0;

    let state;
    if (po.status === 'closed' || po.status === 'cancelled') state = po.status;
    else if (!anySold) state = 'open';
    else if (allLinesFulfilled) state = 'fulfilled';
    else state = 'partial';

    result.set(po.id, {
      fulfilment: { ordered: round1(ordered), sold: round1(sold), delivered: round1(delivered), remaining: round1(remaining), percent, state },
      itemFulfilment,
    });
  }

  return result;
}

// Recomputes one PO's customer_purchase_order_items.quantity_fulfilled
// (= quantitySold, kept current for anything that reads the stored column
// directly) and its stored status, inside the caller's transaction. Call
// after any change that could move the numbers: a sale linked to the PO
// created/edited/deleted, or one of its deliveries marked (un)delivered.
//
// Status only ever moves 'open'/'late' -> 'fulfilled' (every line fully sold
// and delivered) or 'fulfilled' -> 'open' (no longer true) — a PO a human
// has set to 'closed'/'cancelled' is never touched, though its
// quantity_fulfilled columns still get kept accurate.
async function recomputeCustomerPoStatus(trx, poId) {
  if (!poId) return;
  const po = await trx('customer_purchase_orders').where({ id: poId }).first();
  if (!po) return;

  const computed = await computePoFulfilment(trx, [po]);
  const { fulfilment, itemFulfilment } = computed.get(poId);

  for (const [itemId, f] of itemFulfilment) {
    await trx('customer_purchase_order_items').where({ id: itemId }).update({ quantity_fulfilled: f.quantitySold });
  }

  if (po.status === 'closed' || po.status === 'cancelled') return;

  if (fulfilment.state === 'fulfilled' && (po.status === 'open' || po.status === 'late')) {
    await trx('customer_purchase_orders').where({ id: poId }).update({ status: 'fulfilled', updated_at: new Date() });
  } else if (fulfilment.state !== 'fulfilled' && po.status === 'fulfilled') {
    await trx('customer_purchase_orders').where({ id: poId }).update({ status: 'open', updated_at: new Date() });
  }
}

module.exports = { computePoFulfilment, recomputeCustomerPoStatus };
