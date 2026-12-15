const express = require('express');
const router = express.Router();
const { getActiveConnectionForCompany } = require('../zoho/zohoAuth');
const zohoClient = require('../zoho/zohoClient');
const { recomputeCustomerPoStatus } = require('../utils/poFulfilment');
const { applyDeliveryStockEffect } = require('../utils/deliveryStock');

/**
 * Best-effort push of a just-created sale out to Zoho Books as a real
 * invoice (AIDA roadmap item 5) — same "never block or roll back the local
 * action" convention as BigCommerce/Razorpay elsewhere in this codebase.
 * Deliberately called AFTER the sale's own DB transaction commits (an
 * external network call has no business being inside that transaction),
 * and never awaited by the request handler — a slow or failing Zoho call
 * must never delay the sale-creation response.
 */
async function pushSaleToZoho(db, io, company, sale, customer, lineItems) {
  // Zoho Books is its own toggleable module (like Sitara's own module
  // suite), not something that silently activates just because a
  // connection happens to exist — a company can have a connection
  // configured and the module turned off, and this must stay quiet then.
  const enabledModules = Array.isArray(company.enabled_modules) ? company.enabled_modules : [];
  if (!enabledModules.includes('zoho_books')) return;

  const conn = await getActiveConnectionForCompany(company.id);
  if (!conn) return; // module enabled but no connection linked yet — leave zoho_sync_status null, not 'failed'

  try {
    const { zohoInvoiceId } = await zohoClient.createInvoice(company.id, {
      customer: { name: customer.name, email: customer.email, phone: customer.phone },
      lineItems: lineItems.map((li) => ({ name: li.name, quantity: li.quantity, rate: li.unitPrice })),
      invoiceNumber: sale.sale_number,
      date: sale.sale_date,
    });
    await db('sales').where({ id: sale.id }).update({ zoho_invoice_id: zohoInvoiceId, zoho_sync_status: 'synced', zoho_sync_error: null });
  } catch (e) {
    console.error(`[sales] Zoho invoice push failed for ${sale.sale_number}:`, e.message);
    await db('sales').where({ id: sale.id }).update({ zoho_sync_status: 'failed', zoho_sync_error: e.message.slice(0, 4000) });
  }

  // The push happens AFTER the sale-creation response already went out, so
  // this is the only way the frontend finds out it finished (success or
  // failure) without polling — same 'sales:' event-naming convention as
  // sales:sale_created below.
  const updated = await db('sales').where({ id: sale.id }).first();
  io.to(company.slug).emit('sales:zoho_sync_updated', mapSale(updated));
}

// ── Row mappers ────────────────────────────────────────────────────────────────
const mapSale = (r) => r && ({
  id: r.id, saleNumber: r.sale_number, customerId: r.customer_id,
  customerPoId: r.customer_po_id,
  saleDate: r.sale_date,
  subtotal: Number(r.subtotal || 0), tax: Number(r.tax || 0), total: Number(r.total || 0),
  isDelivered: !!r.is_delivered, notes: r.notes,
  createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
  // null/null/null when this company has no Zoho Books connection, or the
  // 'zoho_books' module isn't enabled — not an error state, just "not
  // applicable". 'synced'/'failed' only appear once a real push attempt
  // happened (see pushSaleToZoho above).
  zohoInvoiceId: r.zoho_invoice_id || null,
  zohoSyncStatus: r.zoho_sync_status || null,
  zohoSyncError: r.zoho_sync_error || null,
});

const mapSaleItem = (r) => r && ({
  id: r.id, saleId: r.sale_id,
  assemblyUnitId: r.assembly_unit_id, itemId: r.item_id,
  serialNumber: r.serial_number,
  quantity: Number(r.quantity), unitPrice: Number(r.unit_price), lineTotal: Number(r.line_total),
});

const mapDelivery = (r) => r && ({
  id: r.id, deliveryNumber: r.delivery_number, saleId: r.sale_id,
  deliveryAddress: r.delivery_address, deliveryLocation: r.delivery_location,
  scheduledDate: r.scheduled_date, deliveredDate: r.delivered_date,
  delivered: !!r.delivered, notes: r.notes,
  createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

// recomputeCustomerPoStatus is now shared (src/utils/poFulfilment.js) — it
// also keeps customer_purchase_order_items.quantity_fulfilled in sync, and
// bases the fulfilled/open transition on actual sold/delivered QUANTITIES
// per line rather than "every linked sale has some delivered delivery".

// Helper: generate next sale number
async function nextSaleNumber(db) {
  const last = await db('sales').orderBy('created_at', 'desc').first();
  if (!last || !last.sale_number) return 'SALE-0001';
  const match = last.sale_number.match(/(\d+)$/);
  const next = match ? parseInt(match[1], 10) + 1 : 1;
  return 'SALE-' + String(next).padStart(4, '0');
}

async function nextDeliveryNumber(db) {
  const last = await db('deliveries').orderBy('created_at', 'desc').first();
  if (!last || !last.delivery_number) return 'DEL-0001';
  const match = last.delivery_number.match(/(\d+)$/);
  const next = match ? parseInt(match[1], 10) + 1 : 1;
  return 'DEL-' + String(next).padStart(4, '0');
}

// ── Sales ─────────────────────────────────────────────────────────────────────

router.get('/', async (req, res) => {
  try {
    let q = req.db('sales');
    if (req.query.customerId) q = q.where({ customer_id: req.query.customerId });
    if (req.query.isDelivered !== undefined) q = q.where({ is_delivered: req.query.isDelivered === 'true' ? 1 : 0 });
    const rows = await q.orderBy('sale_date', 'desc');
    res.json(rows.map(mapSale));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/:slug/sales/deliveries and PATCH /api/:slug/sales/deliveries/:id
// MUST be registered before the generic GET/PATCH /:id routes below. Express
// matches routes in registration order, and /:id matches ANY path segment —
// including literally the word "deliveries". With the old ordering, every
// request to GET /sales/deliveries or PATCH /sales/deliveries/:id was being
// silently intercepted by the generic /:id handler (which tried to treat
// "deliveries" as a sale id, found nothing, and returned a 404/error JSON
// object instead of the expected array/delivery object). That's what broke
// the Deliveries page and the whole "mark as delivered" workflow — not a
// module permission issue, a genuine route-ordering bug.
router.get('/deliveries', async (req, res) => {
  try {
    let q = req.db('deliveries');
    if (req.query.delivered !== undefined) q = q.where({ delivered: req.query.delivered === 'true' ? 1 : 0 });
    const rows = await q.orderBy('created_at', 'desc');
    res.json(rows.map(mapDelivery));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /api/:slug/sales/deliveries/:id
router.patch('/deliveries/:id', async (req, res) => {
  try {
    const b = req.body;
    const updates = { updated_at: new Date() };
    if (b.deliveryAddress !== undefined) updates.delivery_address = b.deliveryAddress;
    if (b.deliveryLocation !== undefined) updates.delivery_location = b.deliveryLocation;
    if (b.scheduledDate !== undefined) updates.scheduled_date = b.scheduledDate;
    if (b.notes !== undefined) updates.notes = b.notes;
    let handledInTransaction = false;
    if (b.delivered !== undefined) {
      updates.delivered = b.delivered ? 1 : 0;
      updates.delivered_date = b.delivered ? new Date() : null;
      // Mirror onto the sale, move the delivered units' stock lots in
      // lockstep with the is_delivered transition (applyDeliveryStockEffect
      // above), and recompute the linked customer PO's status (if any).
      // ("Sold" figures are calculated from sale_items, so nothing to count
      // here.) Guarded on an actual 0->1 (or 1->0) transition so re-saving
      // other delivery fields on an already-delivered row never
      // double-counts the stock movement or re-triggers the PO recompute.
      // Everything (including the delivery's own `updates`) runs in ONE
      // transaction — recomputeCustomerPoStatus reads this same delivery's
      // `delivered` flag back out, so it must already reflect the new
      // value, not the pre-update one.
      const delivery = await req.db('deliveries').where({ id: req.params.id }).first();
      if (delivery) {
        const sale = await req.db('sales').where({ id: delivery.sale_id }).first();
        if (sale) {
          const wasDelivered = !!sale.is_delivered;
          const nowDelivered = !!b.delivered;
          if (wasDelivered !== nowDelivered) {
            await req.db.transaction(async (trx) => {
              await trx('deliveries').where({ id: req.params.id }).update(updates);
              await trx('sales').where({ id: delivery.sale_id }).update({ is_delivered: nowDelivered ? 1 : 0 });
              await applyDeliveryStockEffect(trx, delivery.sale_id, nowDelivered);
              await recomputeCustomerPoStatus(trx, sale.customer_po_id);
            });
            handledInTransaction = true;
          }
        }
      }
    }
    if (!handledInTransaction) {
      await req.db('deliveries').where({ id: req.params.id }).update(updates);
    }
    const saved = await req.db('deliveries').where({ id: req.params.id }).first();
    if (!saved) return res.status(404).json({ error: 'Delivery not found' });
    req.io.to(req.company.slug).emit('sales:delivery_updated', mapDelivery(saved));
    res.json(mapDelivery(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    const sale = await req.db('sales').where({ id: req.params.id }).first();
    if (!sale) return res.status(404).json({ error: 'Sale not found' });
    const items = await req.db('sale_items').where({ sale_id: req.params.id });
    // Enrich sale items with serial numbers from mfg_assembly_units
    const enriched = await Promise.all(items.map(async (item) => {
      const unit = await req.db('mfg_assembly_units').where({ id: item.assembly_unit_id }).first();
      return { ...mapSaleItem(item), serialNumber: unit?.serial_number || null };
    }));
    const delivery = await req.db('deliveries').where({ sale_id: req.params.id }).first();
    res.json({ ...mapSale(sale), items: enriched, delivery: delivery ? mapDelivery(delivery) : null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/sales
// Body: { customerId, customerPoId?, saleDate?, tax?, notes,
//         items: [{ assemblyUnitId, unitPrice }] }
router.post('/', async (req, res) => {
  try {
    const { customerId, customerPoId, saleDate, tax, notes, items } = req.body;
    if (!customerId) return res.status(400).json({ error: 'customerId is required' });
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'At least one item is required' });

    const customer = await req.db('customers').where({ id: customerId }).first();
    if (!customer) return res.status(400).json({ error: 'Customer not found' });

    // Validate each unit exists, is not already sold, and get its item
    for (const item of items) {
      const unit = await req.db('mfg_assembly_units').where({ id: item.assemblyUnitId }).first();
      if (!unit) return res.status(400).json({ error: `Assembly unit ${item.assemblyUnitId} not found` });
      if (unit.sold) return res.status(400).json({ error: `Unit ${unit.serial_number || item.assemblyUnitId} has already been sold` });
    }

    const saleId = 'sale_' + Date.now();
    const saleNumber = await nextSaleNumber(req.db);
    let subtotal = 0;

    await req.db.transaction(async (trx) => {
      // The parent `sales` row must exist before any `sale_items` row can
      // reference it via the sale_id foreign key — SQL Server checks FKs
      // immediately (no deferred constraint checking), so inserting child
      // rows first always fails. Compute the totals up front from the
      // request, then insert sales -> sale_items -> per-unit side effects,
      // in that order.
      let subtotalCalc = 0;
      for (const item of items) {
        subtotalCalc += Number(item.quantity || 1) * Number(item.unitPrice);
      }
      const taxAmt = Number(tax || 0);
      const total = subtotalCalc + taxAmt;

      await trx('sales').insert({
        id: saleId, sale_number: saleNumber, customer_id: customerId,
        customer_po_id: customerPoId || null,
        sale_date: saleDate || new Date(),
        subtotal: subtotalCalc, tax: taxAmt, total,
        is_delivered: 0, notes: notes || null,
        created_by: req.user?.userId || null,
      });

      for (const item of items) {
        const unit = await trx('mfg_assembly_units').where({ id: item.assemblyUnitId }).first();
        const asm = await trx('mfg_assemblies').where({ id: unit.assembly_id }).first();
        const lineTotal = Number(item.quantity || 1) * Number(item.unitPrice);
        subtotal += lineTotal;

        await trx('sale_items').insert({
          id: 'si_' + Date.now() + Math.random().toString(36).slice(2, 6),
          sale_id: saleId,
          assembly_unit_id: item.assemblyUnitId,
          item_id: asm.product_item_id,
          quantity: item.quantity || 1,
          unit_price: item.unitPrice,
          line_total: lineTotal,
        });

        // Mark the unit as sold. (The item's "Sold" figure is calculated
        // from sale_items by GET /inventory/items — no counter to update.)
        await trx('mfg_assembly_units').where({ id: item.assemblyUnitId }).update({ sold: 1 });
      }

      // Update customer lifetime_value
      const { sum } = await trx('sales').where({ customer_id: customerId }).sum('total as sum').first();
      await trx('customers').where({ id: customerId }).update({ lifetime_value: sum || 0 });

      await recomputeCustomerPoStatus(trx, customerPoId || null);
    });

    const saved = await req.db('sales').where({ id: saleId }).first();
    req.io.to(req.company.slug).emit('sales:sale_created', mapSale(saved));
    res.json(mapSale(saved));

    // Fire-and-forget — see pushSaleToZoho's own comment for why this is
    // never awaited. A no-op (not an error) for any company with no Zoho
    // connection linked (checked first thing inside the function).
    const zohoLineItems = await req.db('sale_items as si')
      .join('inv_items as i', 'i.id', 'si.item_id')
      .where('si.sale_id', saleId)
      .select('si.quantity', 'si.unit_price as unitPrice', 'i.display_name', 'i.name');
    const saleForZoho = { ...saved, sale_date: new Date(saved.sale_date).toISOString().slice(0, 10) };
    pushSaleToZoho(req.db, req.io, req.company, saleForZoho, customer, zohoLineItems.map((li) => ({
      name: li.display_name || li.name, quantity: Number(li.quantity), unitPrice: Number(li.unitPrice),
    }))).catch((e) => console.error(`[sales] unexpected error pushing ${saved.sale_number} to Zoho:`, e.message));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/:id', async (req, res) => {
  try {
    const b = req.body;
    const existing = await req.db('sales').where({ id: req.params.id }).first();
    if (!existing) return res.status(404).json({ error: 'Sale not found' });

    const updates = { updated_at: new Date() };
    if (b.notes !== undefined) updates.notes = b.notes;
    if (b.saleDate !== undefined) updates.sale_date = b.saleDate;
    if (b.customerPoId !== undefined) updates.customer_po_id = b.customerPoId;
    // The auto-assigned SALE-0001 etc is just a default — lets a customer
    // put their own invoice number/reference on it instead. sale_number has
    // a UNIQUE index (11_module_sales.sql), so check for a clash first
    // rather than letting the DB throw a raw constraint error.
    if (b.saleNumber !== undefined) {
      const saleNumber = String(b.saleNumber || '').trim();
      if (!saleNumber) return res.status(400).json({ error: 'Sale number cannot be empty' });
      if (saleNumber.length > 50) return res.status(400).json({ error: 'Sale number must be 50 characters or fewer' });
      if (saleNumber.toLowerCase() !== existing.sale_number.toLowerCase()) {
        const clash = await req.db('sales').whereRaw('LOWER(sale_number) = ?', [saleNumber.toLowerCase()]).first();
        if (clash) return res.status(400).json({ error: `Sale number "${saleNumber}" is already in use` });
      }
      updates.sale_number = saleNumber;
    }

    // customerPoId can be reassigned here — both the PO being moved OFF of
    // and the PO being moved ONTO need their fulfilment/status recomputed,
    // not just the new one.
    const oldPoId = existing.customer_po_id;
    const newPoId = b.customerPoId !== undefined ? b.customerPoId : oldPoId;

    await req.db.transaction(async (trx) => {
      await trx('sales').where({ id: req.params.id }).update(updates);
      await recomputeCustomerPoStatus(trx, oldPoId);
      if (newPoId !== oldPoId) await recomputeCustomerPoStatus(trx, newPoId);
    });

    const saved = await req.db('sales').where({ id: req.params.id }).first();
    req.io.to(req.company.slug).emit('sales:sale_updated', mapSale(saved));
    res.json(mapSale(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id', async (req, res) => {
  try {
    const sale = await req.db('sales').where({ id: req.params.id }).first();
    if (!sale) return res.status(404).json({ error: 'Sale not found' });

    const saleItems = await req.db('sale_items').where({ sale_id: req.params.id });
    const delivery = await req.db('deliveries').where({ sale_id: req.params.id }).first();

    await req.db.transaction(async (trx) => {
      // If this sale's delivery was marked delivered, put its stock back
      // FIRST (reads sale_items itself, so it must run before they're
      // deleted below) — the exact gap the bug report's point 3 called out:
      // deleting a delivered sale used to just drop the rows and leave the
      // (already wrong) stock untouched either way.
      if (delivery?.delivered) {
        await applyDeliveryStockEffect(trx, req.params.id, false);
      }

      // Unmark all units as sold before deleting — the exact reverse of
      // create (which only marks them sold; "Sold" figures are calculated
      // from sale_items, so deleting the rows below removes them from it).
      for (const item of saleItems) {
        await trx('mfg_assembly_units').where({ id: item.assembly_unit_id }).update({ sold: 0 });
      }

      await trx('delivery_items')
        .whereIn('sale_item_id', saleItems.map(i => i.id)).delete();
      await trx('deliveries').where({ sale_id: req.params.id }).delete();
      await trx('sale_items').where({ sale_id: req.params.id }).delete();
      await trx('sales').where({ id: req.params.id }).delete();

      await recomputeCustomerPoStatus(trx, sale.customer_po_id);
    });

    // Recompute lifetime value
    const { sum } = await req.db('sales').where({ customer_id: sale.customer_id }).sum('total as sum').first();
    await req.db('customers').where({ id: sale.customer_id }).update({ lifetime_value: sum || 0 });

    req.io.to(req.company.slug).emit('sales:sale_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Deliveries ────────────────────────────────────────────────────────────────

// POST /api/:slug/sales/:id/delivery — create delivery for a sale
router.post('/:id/delivery', async (req, res) => {
  try {
    const sale = await req.db('sales').where({ id: req.params.id }).first();
    if (!sale) return res.status(404).json({ error: 'Sale not found' });
    const existing = await req.db('deliveries').where({ sale_id: req.params.id }).first();
    if (existing) return res.status(400).json({ error: 'A delivery already exists for this sale' });

    const { deliveryAddress, deliveryLocation, scheduledDate, notes } = req.body;
    const deliveryNumber = await nextDeliveryNumber(req.db);
    const id = 'del_' + Date.now();

    await req.db('deliveries').insert({
      id, delivery_number: deliveryNumber, sale_id: req.params.id,
      delivery_address: deliveryAddress || null,
      delivery_location: deliveryLocation || null,
      scheduled_date: scheduledDate || null,
      delivered: 0, notes: notes || null,
      created_by: req.user?.userId || null,
    });
    const saved = await req.db('deliveries').where({ id }).first();
    req.io.to(req.company.slug).emit('sales:delivery_created', mapDelivery(saved));
    res.json(mapDelivery(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;