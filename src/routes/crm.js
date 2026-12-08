const express = require('express');
const router = express.Router();
const { computePoFulfilment, recomputeCustomerPoStatus } = require('../utils/poFulfilment');

// ── Row mappers ────────────────────────────────────────────────────────────────
const mapLead = (r) => r && ({
  id: r.id, name: r.name, company: r.company, email: r.email, phone: r.phone,
  position: r.position, source: r.source, status: r.status,
  estimatedValue: r.estimated_value != null ? Number(r.estimated_value) : null,
  notes: r.notes, assignedTo: r.assigned_to,
  convertedToProspectId: r.converted_to_prospect_id, convertedAt: r.converted_at,
  createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

const mapProspect = (r) => r && ({
  id: r.id, name: r.name, company: r.company, email: r.email, phone: r.phone,
  position: r.position, source: r.source, status: r.status,
  estimatedValue: r.estimated_value != null ? Number(r.estimated_value) : null,
  notes: r.notes, assignedTo: r.assigned_to,
  originalLeadId: r.original_lead_id,
  convertedToCustomerId: r.converted_to_customer_id, convertedAt: r.converted_at,
  createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

const mapCustomer = (r) => r && ({
  id: r.id, name: r.name, company: r.company, email: r.email, phone: r.phone,
  position: r.position, source: r.source, status: r.status,
  lifetimeValue: Number(r.lifetime_value || 0),
  billingAddress: r.billing_address, shippingAddress: r.shipping_address,
  notes: r.notes, assignedTo: r.assigned_to,
  originalProspectId: r.original_prospect_id,
  createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

const mapPO = (r) => r && ({
  id: r.id, poNumber: r.po_number, customerId: r.customer_id,
  status: r.status, orderDate: r.order_date, deliveryDate: r.delivery_date,
  totalValue: r.total_value != null ? Number(r.total_value) : null,
  paymentTerms: r.payment_terms,
  notes: r.notes, createdAt: r.created_at, updatedAt: r.updated_at,
});

const mapPOItem = (r) => r && ({
  id: r.id, purchaseOrderId: r.purchase_order_id, itemId: r.item_id,
  bomId: r.bom_id, assemblyQuantity: r.assembly_quantity != null ? Number(r.assembly_quantity) : null,
  quantity: r.quantity != null ? Number(r.quantity) : null,
  quantityFulfilled: Number(r.quantity_fulfilled || 0),
  unitPrice: r.unit_price != null ? Number(r.unit_price) : null,
  lineTotal: r.line_total != null ? Number(r.line_total) : null,
});

// Helper: which table does an id prefix map to?
function tableForId(id) {
  if (!id) return null;
  if (id.startsWith('lead_')) return 'leads';
  if (id.startsWith('prospect_')) return 'prospects';
  if (id.startsWith('customer_')) return 'customers';
  return null;
}
function mapFnForTable(table) {
  return { leads: mapLead, prospects: mapProspect, customers: mapCustomer }[table];
}

// ── Leads ─────────────────────────────────────────────────────────────────────

router.get('/leads', async (req, res) => {
  try {
    let q = req.db('leads');
    if (req.query.status) q = q.where({ status: req.query.status });
    const rows = await q.orderBy('updated_at', 'desc');
    res.json(rows.map(mapLead));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/leads/:id', async (req, res) => {
  try {
    const row = await req.db('leads').where({ id: req.params.id }).first();
    if (!row) return res.status(404).json({ error: 'Lead not found' });
    res.json(mapLead(row));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Leads only use the statuses that come before qualification. Prospect-stage
// statuses (Negotiation, Proposal, Won) belong on the prospect after the lead
// is qualified. Matching is case-insensitive; the canonical spelling is saved.
const LEAD_STATUSES = ['New', 'Contacted', 'Qualified', 'Lost'];
const INVALID_LEAD_STATUS = 'Invalid lead status. Use Negotiation, Proposal or Won on the prospect after qualifying.';
const normalizeLeadStatus = (v) => {
  if (typeof v !== 'string') return null;
  const t = v.trim().toLowerCase();
  return LEAD_STATUSES.find((s) => s.toLowerCase() === t) || null;
};

router.post('/leads', async (req, res) => {
  try {
    const { name, company, email, phone, position, source, assignedTo, status, estimatedValue, notes } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    let leadStatus = 'New';
    if (status !== undefined && status !== null && status !== '') {
      leadStatus = normalizeLeadStatus(status);
      if (!leadStatus) return res.status(400).json({ error: INVALID_LEAD_STATUS });
    }
    const id = 'lead_' + Date.now();
    await req.db('leads').insert({
      id, name, company: company || null, email: email || null, phone: phone || null,
      position: position || null, source: source || null,
      assigned_to: assignedTo || null, status: leadStatus,
      estimated_value: estimatedValue != null ? estimatedValue : null,
      notes: notes || null, created_by: req.user?.userId || null,
    });
    let saved = await req.db('leads').where({ id }).first();

    // Auto-conversion on create: a lead created as "Qualified" moves to
    // Prospects right away, same as PATCH /leads/:id.
    let autoConvertedProspect = null;
    if (leadStatus === 'Qualified') {
      autoConvertedProspect = await convertLeadToProspectInternal(req.db, req.io, req.company.slug, req.user?.userId, saved);
      if (autoConvertedProspect) saved = await req.db('leads').where({ id }).first();
    }

    req.io.to(req.company.slug).emit('crm:lead_created', mapLead(saved));
    res.json(autoConvertedProspect ? { ...mapLead(saved), autoConvertedToProspect: mapProspect(autoConvertedProspect) } : mapLead(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Shared conversion logic used by both the manual "Convert to Prospect"
// button and the automatic trigger when a lead's status is set to
// "Qualified" (see PATCH /leads/:id below). Returns the new prospect row,
// or null if this lead was already converted.
async function convertLeadToProspectInternal(db, io, companySlug, userId, lead) {
  if (lead.converted_to_prospect_id) return null;
  const prospectId = 'prospect_' + Date.now();
  await db('prospects').insert({
    id: prospectId, name: lead.name, company: lead.company,
    email: lead.email, phone: lead.phone, position: lead.position,
    source: lead.source, status: 'Contacted',
    estimated_value: lead.estimated_value, notes: lead.notes,
    assigned_to: lead.assigned_to, original_lead_id: lead.id,
    created_by: userId || null,
  });
  await db('leads').where({ id: lead.id }).update({
    converted_to_prospect_id: prospectId, converted_at: new Date(),
  });
  const saved = await db('prospects').where({ id: prospectId }).first();
  io.to(companySlug).emit('crm:prospect_created', mapProspect(saved));
  return saved;
}

router.patch('/leads/:id', async (req, res) => {
  try {
    const b = req.body;
    const updates = { updated_at: new Date() };
    if (b.status !== undefined) {
      const leadStatus = normalizeLeadStatus(b.status);
      if (!leadStatus) return res.status(400).json({ error: INVALID_LEAD_STATUS });
      updates.status = leadStatus;
    }
    if (b.name !== undefined) updates.name = b.name;
    if (b.company !== undefined) updates.company = b.company;
    if (b.email !== undefined) updates.email = b.email;
    if (b.phone !== undefined) updates.phone = b.phone;
    if (b.position !== undefined) updates.position = b.position;
    if (b.source !== undefined) updates.source = b.source;
    if (b.assignedTo !== undefined) updates.assigned_to = b.assignedTo;
    if (b.estimatedValue !== undefined) updates.estimated_value = b.estimatedValue;
    if (b.notes !== undefined) updates.notes = b.notes;
    await req.db('leads').where({ id: req.params.id }).update(updates);
    const saved = await req.db('leads').where({ id: req.params.id }).first();
    if (!saved) return res.status(404).json({ error: 'Lead not found' });

    // Auto-conversion: setting a lead's status to "Qualified" moves it to
    // Prospects automatically, same as clicking the manual Convert button.
    // Only fires on the transition into Qualified (not e.g. re-saving an
    // already-Qualified lead) and only if it hasn't been converted already.
    let autoConvertedProspect = null;
    if (b.status !== undefined && String(b.status).toLowerCase() === 'qualified' && !saved.converted_to_prospect_id) {
      autoConvertedProspect = await convertLeadToProspectInternal(req.db, req.io, req.company.slug, req.user?.userId, saved);
    }

    req.io.to(req.company.slug).emit('crm:lead_updated', mapLead(saved));
    const response = mapLead(autoConvertedProspect ? await req.db('leads').where({ id: req.params.id }).first() : saved);
    res.json(autoConvertedProspect ? { ...response, autoConvertedToProspect: mapProspect(autoConvertedProspect) } : response);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/leads/:id', async (req, res) => {
  try {
    const lead = await req.db('leads').where({ id: req.params.id }).first();
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    // A converted lead has a prospect row pointing back at it via
    // original_lead_id (FK_prospects_lead) — deleting the lead outright
    // fails on that FK. The prospect itself already carries its own copy of
    // the lead's data (name/company/etc. were copied over at conversion
    // time), so clearing the back-reference is safe: it just means "this
    // prospect's original lead record no longer exists", not a data loss.
    if (lead.converted_to_prospect_id) {
      await req.db('prospects').where({ id: lead.converted_to_prospect_id }).update({ original_lead_id: null });
    }
    await req.db('leads').where({ id: req.params.id }).delete();
    req.io.to(req.company.slug).emit('crm:lead_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/crm/leads/:id/convert-to-prospect
router.post('/leads/:id/convert-to-prospect', async (req, res) => {
  try {
    const lead = await req.db('leads').where({ id: req.params.id }).first();
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (lead.converted_to_prospect_id) {
      return res.status(400).json({ error: 'This lead has already been converted to a prospect' });
    }
    const saved = await convertLeadToProspectInternal(req.db, req.io, req.company.slug, req.user?.userId, lead);
    res.json(mapProspect(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Prospects ─────────────────────────────────────────────────────────────────

router.get('/prospects', async (req, res) => {
  try {
    let q = req.db('prospects');
    if (req.query.status) q = q.where({ status: req.query.status });
    const rows = await q.orderBy('updated_at', 'desc');
    res.json(rows.map(mapProspect));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Prospect statuses accepted when a status is being set (case-insensitive;
// the canonical spelling is saved). Existing prospects with other statuses
// (e.g. "Qualified") stay readable; they are only checked when changed.
const PROSPECT_STATUSES = ['Contacted', 'Demo Scheduled', 'Demo Completed', 'Proposal', 'Negotiation', 'Won', 'Lost'];
const normalizeProspectStatus = (v) => {
  if (typeof v !== 'string') return null;
  const t = v.trim().replace(/\s+/g, ' ').toLowerCase();
  return PROSPECT_STATUSES.find((s) => s.toLowerCase() === t) || null;
};

// POST /api/:slug/crm/prospects — direct creation, for when a prospect
// starts here rather than arriving via lead conversion (the "+ Add
// Prospect" button on the Prospects page). This route was missing entirely,
// which is why calling it hit Express's default 404 HTML error page instead
// of a JSON response — surfacing as "Unexpected token '<'" in the browser
// when the frontend tried to JSON.parse() that HTML.
router.post('/prospects', async (req, res) => {
  try {
    const { name, company, email, phone, position, source, assignedTo, status, estimatedValue, notes } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    let prospectStatus = 'Contacted';
    if (status !== undefined && status !== null && status !== '') {
      prospectStatus = normalizeProspectStatus(status);
      if (!prospectStatus) return res.status(400).json({ error: 'Invalid prospect status' });
    }
    const id = 'prospect_' + Date.now();
    await req.db('prospects').insert({
      id, name, company: company || null, email: email || null, phone: phone || null,
      position: position || null, source: source || null,
      assigned_to: assignedTo || null, status: prospectStatus,
      estimated_value: estimatedValue != null ? estimatedValue : null,
      notes: notes || null, created_by: req.user?.userId || null,
    });
    let saved = await req.db('prospects').where({ id }).first();

    // Auto-conversion on create: a prospect created as "Won" moves to
    // Customers right away, same as PATCH /prospects/:id.
    let autoConvertedCustomer = null;
    if (prospectStatus === 'Won') {
      autoConvertedCustomer = await convertProspectToCustomerInternal(req.db, req.io, req.company.slug, req.user?.userId, saved);
      if (autoConvertedCustomer) saved = await req.db('prospects').where({ id }).first();
    }

    req.io.to(req.company.slug).emit('crm:prospect_created', mapProspect(saved));
    res.json(autoConvertedCustomer ? { ...mapProspect(saved), autoConvertedToCustomer: mapCustomer(autoConvertedCustomer) } : mapProspect(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/prospects/:id', async (req, res) => {
  try {
    const row = await req.db('prospects').where({ id: req.params.id }).first();
    if (!row) return res.status(404).json({ error: 'Prospect not found' });
    res.json(mapProspect(row));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Shared conversion logic used by both the manual "Convert to Customer"
// button and the automatic trigger when a prospect's status is set to "Won"
// (see PATCH /prospects/:id below).
async function convertProspectToCustomerInternal(db, io, companySlug, userId, prospect) {
  if (prospect.converted_to_customer_id) return null;
  const customerId = 'customer_' + Date.now();
  await db('customers').insert({
    id: customerId, name: prospect.name, company: prospect.company,
    email: prospect.email, phone: prospect.phone, position: prospect.position,
    source: prospect.source, status: 'Active',
    notes: prospect.notes, assigned_to: prospect.assigned_to,
    original_prospect_id: prospect.id,
    created_by: userId || null,
  });
  await db('prospects').where({ id: prospect.id }).update({
    converted_to_customer_id: customerId, converted_at: new Date(),
  });
  const saved = await db('customers').where({ id: customerId }).first();
  io.to(companySlug).emit('crm:customer_created', mapCustomer(saved));
  return saved;
}

router.patch('/prospects/:id', async (req, res) => {
  try {
    const b = req.body;
    const updates = { updated_at: new Date() };
    if (b.status !== undefined) {
      const prospectStatus = normalizeProspectStatus(b.status);
      if (!prospectStatus) return res.status(400).json({ error: 'Invalid prospect status' });
      updates.status = prospectStatus;
    }
    if (b.name !== undefined) updates.name = b.name;
    if (b.company !== undefined) updates.company = b.company;
    if (b.email !== undefined) updates.email = b.email;
    if (b.phone !== undefined) updates.phone = b.phone;
    if (b.position !== undefined) updates.position = b.position;
    if (b.source !== undefined) updates.source = b.source;
    if (b.assignedTo !== undefined) updates.assigned_to = b.assignedTo;
    if (b.estimatedValue !== undefined) updates.estimated_value = b.estimatedValue;
    if (b.notes !== undefined) updates.notes = b.notes;
    await req.db('prospects').where({ id: req.params.id }).update(updates);
    const saved = await req.db('prospects').where({ id: req.params.id }).first();
    if (!saved) return res.status(404).json({ error: 'Prospect not found' });

    // Auto-conversion: setting a prospect's status to "Won" moves it to
    // Customers automatically, same as clicking the manual Convert button.
    let autoConvertedCustomer = null;
    if (b.status !== undefined && String(b.status).toLowerCase() === 'won' && !saved.converted_to_customer_id) {
      autoConvertedCustomer = await convertProspectToCustomerInternal(req.db, req.io, req.company.slug, req.user?.userId, saved);
    }

    req.io.to(req.company.slug).emit('crm:prospect_updated', mapProspect(saved));
    const response = mapProspect(autoConvertedCustomer ? await req.db('prospects').where({ id: req.params.id }).first() : saved);
    res.json(autoConvertedCustomer ? { ...response, autoConvertedToCustomer: mapCustomer(autoConvertedCustomer) } : response);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/prospects/:id', async (req, res) => {
  try {
    const prospect = await req.db('prospects').where({ id: req.params.id }).first();
    if (!prospect) return res.status(404).json({ error: 'Prospect not found' });
    // Same situation as leads: a converted prospect has a customer pointing
    // back at it via original_prospect_id (FK_customers_prospect). Clear
    // that back-reference before deleting — the customer already has its
    // own copy of the data, so nothing is lost.
    if (prospect.converted_to_customer_id) {
      await req.db('customers').where({ id: prospect.converted_to_customer_id }).update({ original_prospect_id: null });
    }
    await req.db('prospects').where({ id: req.params.id }).delete();
    req.io.to(req.company.slug).emit('crm:prospect_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/crm/prospects/:id/convert-to-customer
router.post('/prospects/:id/convert-to-customer', async (req, res) => {
  try {
    const prospect = await req.db('prospects').where({ id: req.params.id }).first();
    if (!prospect) return res.status(404).json({ error: 'Prospect not found' });
    if (prospect.converted_to_customer_id) {
      return res.status(400).json({ error: 'This prospect has already been converted to a customer' });
    }
    const saved = await convertProspectToCustomerInternal(req.db, req.io, req.company.slug, req.user?.userId, prospect);
    res.json(mapCustomer(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Customers ─────────────────────────────────────────────────────────────────

router.get('/customers', async (req, res) => {
  try {
    let q = req.db('customers');
    if (req.query.status) q = q.where({ status: req.query.status });
    const rows = await q.orderBy('updated_at', 'desc');
    res.json(rows.map(mapCustomer));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/crm/customers — direct creation, for when a customer
// starts here rather than arriving via prospect conversion (the "+ Add
// Customer" button). Same missing-route bug as prospects: calling this
// endpoint previously hit a 404 HTML page instead of JSON.
router.post('/customers', async (req, res) => {
  try {
    const { name, company, email, phone, position, source, assignedTo, status, billingAddress, shippingAddress, lifetimeValue, notes } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const id = 'customer_' + Date.now();
    await req.db('customers').insert({
      id, name, company: company || null, email: email || null, phone: phone || null,
      position: position || null, source: source || null,
      assigned_to: assignedTo || null, status: status || 'Active',
      billing_address: billingAddress || null, shipping_address: shippingAddress || null,
      lifetime_value: lifetimeValue != null ? lifetimeValue : 0,
      notes: notes || null, created_by: req.user?.userId || null,
    });
    const saved = await req.db('customers').where({ id }).first();
    req.io.to(req.company.slug).emit('crm:customer_created', mapCustomer(saved));
    res.json(mapCustomer(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/customers/:id', async (req, res) => {
  try {
    const row = await req.db('customers').where({ id: req.params.id }).first();
    if (!row) return res.status(404).json({ error: 'Customer not found' });
    res.json(mapCustomer(row));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/customers/:id', async (req, res) => {
  try {
    const b = req.body;
    const updates = { updated_at: new Date() };
    if (b.name !== undefined) updates.name = b.name;
    if (b.company !== undefined) updates.company = b.company;
    if (b.email !== undefined) updates.email = b.email;
    if (b.phone !== undefined) updates.phone = b.phone;
    if (b.position !== undefined) updates.position = b.position;
    if (b.source !== undefined) updates.source = b.source;
    if (b.assignedTo !== undefined) updates.assigned_to = b.assignedTo;
    if (b.status !== undefined) updates.status = b.status;
    if (b.billingAddress !== undefined) updates.billing_address = b.billingAddress;
    if (b.shippingAddress !== undefined) updates.shipping_address = b.shippingAddress;
    if (b.lifetimeValue !== undefined) updates.lifetime_value = b.lifetimeValue;
    if (b.notes !== undefined) updates.notes = b.notes;
    await req.db('customers').where({ id: req.params.id }).update(updates);
    const saved = await req.db('customers').where({ id: req.params.id }).first();
    if (!saved) return res.status(404).json({ error: 'Customer not found' });
    req.io.to(req.company.slug).emit('crm:customer_updated', mapCustomer(saved));
    res.json(mapCustomer(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/customers/:id', async (req, res) => {
  try {
    const hasPOs = await req.db('customer_purchase_orders').where({ customer_id: req.params.id }).first();
    if (hasPOs) return res.status(400).json({ error: 'This customer has purchase orders and cannot be deleted.' });
    // sales.customer_id also references customers (FK_sales_customer) and
    // wasn't being checked here — a customer with sales but no POs would
    // still hit a raw FK failure instead of this clear message.
    const hasSales = await req.db('sales').where({ customer_id: req.params.id }).first();
    if (hasSales) return res.status(400).json({ error: 'This customer has sales records and cannot be deleted.' });
    await req.db('customers').where({ id: req.params.id }).delete();
    req.io.to(req.company.slug).emit('crm:customer_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Customer Purchase Orders ───────────────────────────────────────────────────

// Merges a batch-computed { quantitySold, quantityDelivered, quantityRemaining }
// onto one mapped PO item, overriding quantityFulfilled with the live
// quantitySold so the response is self-consistent even if the stored
// quantity_fulfilled column hasn't been refreshed yet (e.g. before the
// one-time recalculation endpoint below has been run once).
function withItemFulfilment(rawItem, itemFulfilment) {
  const mapped = mapPOItem(rawItem);
  const f = itemFulfilment.get(rawItem.id) || {
    quantitySold: 0, quantityDelivered: 0,
    quantityRemaining: Number(rawItem.bom_id ? rawItem.assembly_quantity : rawItem.quantity) || 0,
  };
  return { ...mapped, ...f, quantityFulfilled: f.quantitySold };
}

router.get('/customer-purchase-orders', async (req, res) => {
  try {
    let q = req.db('customer_purchase_orders');
    if (req.query.customerId) q = q.where({ customer_id: req.query.customerId });
    if (req.query.status) q = q.where({ status: req.query.status });
    const rows = await q.orderBy('order_date', 'desc');

    // Fulfilment for every PO on this page is computed in one small, fixed
    // batch of queries (see computePoFulfilment) — not one query per PO.
    const fulfilmentByPo = await computePoFulfilment(req.db, rows);

    const enriched = await Promise.all(rows.map(async (po) => {
      const items = await req.db('customer_purchase_order_items').where({ purchase_order_id: po.id });
      const customer = await req.db('customers').where({ id: po.customer_id }).first();
      const { fulfilment, itemFulfilment } = fulfilmentByPo.get(po.id) || { fulfilment: null, itemFulfilment: new Map() };
      const itemsWithBomName = await Promise.all(items.map(async (i) => {
        const base = withItemFulfilment(i, itemFulfilment);
        if (i.bom_id) {
          const bom = await req.db('mfg_boms').where({ id: i.bom_id }).first();
          return { ...base, bomName: bom?.name || null };
        }
        return base;
      }));
      return {
        ...mapPO(po),
        customerName: customer?.name || null,
        customerEmail: customer?.email || null,
        items: itemsWithBomName,
        totalQuantity: itemsWithBomName.reduce((s, i) => s + Number(i.assemblyQuantity || i.quantity || 0), 0),
        fulfilment,
      };
    }));
    res.json(enriched);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/customer-purchase-orders/:id', async (req, res) => {
  try {
    const po = await req.db('customer_purchase_orders').where({ id: req.params.id }).first();
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    const items = await req.db('customer_purchase_order_items').where({ purchase_order_id: po.id });
    const fulfilmentByPo = await computePoFulfilment(req.db, [po]);
    const { fulfilment, itemFulfilment } = fulfilmentByPo.get(po.id);
    res.json({ ...mapPO(po), items: items.map((i) => withItemFulfilment(i, itemFulfilment)), fulfilment });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/crm/customer-purchase-orders/recalculate-fulfilment
// One-time (safe to repeat) fix-up for existing data: recomputes
// quantity_fulfilled on every PO's items and re-derives each PO's
// open/fulfilled status from actual sold/delivered quantities, using the
// corrected logic above. Run once after this deploy; harmless to run again
// later (it's the exact same computation recomputeCustomerPoStatus already
// does on every sale/delivery change, just swept across every existing PO
// at once). Reads are batched; writes are still one small transaction per
// PO, since each PO's own rows need their own update.
router.post('/customer-purchase-orders/recalculate-fulfilment', async (req, res) => {
  try {
    const pos = await req.db('customer_purchase_orders').select('id');
    for (const { id } of pos) {
      await req.db.transaction(async (trx) => {
        await recomputeCustomerPoStatus(trx, id);
      });
    }
    res.json({ success: true, posRecalculated: pos.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/customer-purchase-orders', async (req, res) => {
  try {
    const { poNumber, customerId, orderDate, deliveryDate, paymentTerms, notes, items } = req.body;
    if (!poNumber) return res.status(400).json({ error: 'poNumber is required' });
    if (!customerId) return res.status(400).json({ error: 'customerId is required' });
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'At least one BOM line is required' });
    const customer = await req.db('customers').where({ id: customerId }).first();
    if (!customer) return res.status(400).json({ error: 'Customer not found' });

    // A customer PO is only a record of what the customer ordered — it is NOT
    // tied to stock. Creating one never reads or checks inventory /
    // component stock (whatever quantity is entered is saved as-is), and
    // never reserves or moves stock or creates inventory, manufacturing or
    // sales records. Real stock checks happen later, when stock actually
    // moves: building an assembly (manufacturing.js) and recording a sale
    // (sales.js).
    // Every line must reference a BOM — a customer PO line means "N units of
    // this assembly", not raw inventory items ordered directly.
    const preparedLines = [];
    for (const line of items) {
      if (!line.bomId) return res.status(400).json({ error: 'Each PO line must specify a BOM' });
      const qty = Number(line.assemblyQuantity);
      if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: 'Each PO line needs a positive assembly quantity' });
      let unitPrice = 0;
      if (line.unitPrice !== undefined && line.unitPrice !== null && line.unitPrice !== '') {
        unitPrice = Number(line.unitPrice);
        if (!Number.isFinite(unitPrice) || unitPrice < 0) return res.status(400).json({ error: 'Unit price must be a number 0 or more' });
      }

      const bom = await req.db('mfg_boms').where({ id: line.bomId }).first();
      if (!bom) return res.status(400).json({ error: `BOM ${line.bomId} not found` });

      preparedLines.push({ bom, qty, unitPrice });
    }

    const id = 'cpo_' + Date.now();
    await req.db('customer_purchase_orders').insert({
      id, po_number: poNumber, customer_id: customerId,
      order_date: orderDate || new Date(), delivery_date: deliveryDate || null,
      payment_terms: paymentTerms || null,
      notes: notes || null, created_by: req.user?.userId || null,
    });

    let totalValue = 0;
    for (const { bom, qty, unitPrice } of preparedLines) {
      const lineTotal = qty * unitPrice;
      totalValue += lineTotal;
      await req.db('customer_purchase_order_items').insert({
        id: 'cpoi_' + Date.now() + Math.random().toString(36).slice(2, 6),
        purchase_order_id: id,
        bom_id: bom.id,
        assembly_quantity: qty,
        unit_price: unitPrice || null,
        line_total: lineTotal || null,
      });
    }
    await req.db('customer_purchase_orders').where({ id }).update({ total_value: totalValue });

    const saved = await req.db('customer_purchase_orders').where({ id }).first();
    const savedItems = await req.db('customer_purchase_order_items').where({ purchase_order_id: id });
    req.io.to(req.company.slug).emit('crm:customer_po_created', mapPO(saved));
    res.json({ ...mapPO(saved), items: savedItems.map(mapPOItem) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/:slug/crm/customer-purchase-orders/:id/history — order/sales/delivery
// history for the expandable row in the Orders page.
router.get('/customer-purchase-orders/:id/history', async (req, res) => {
  try {
    const po = await req.db('customer_purchase_orders').where({ id: req.params.id }).first();
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    const sales = await req.db('sales').where({ customer_po_id: req.params.id }).orderBy('sale_date', 'desc');
    const saleIds = sales.map(s => s.id);
    const deliveries = saleIds.length
      ? await req.db('deliveries').whereIn('sale_id', saleIds).orderBy('created_at', 'desc')
      : [];
    // Which serial-numbered finished-product unit went out under this PO —
    // joined through sale_items -> mfg_assembly_units (every sale item is a
    // specific manufactured unit, see src/routes/sales.js) so the PO's own
    // history shows exactly what was delivered to this customer, by serial.
    const saleItems = saleIds.length
      ? await req.db('sale_items')
          .whereIn('sale_items.sale_id', saleIds)
          .leftJoin('mfg_assembly_units', 'sale_items.assembly_unit_id', 'mfg_assembly_units.id')
          .leftJoin('inv_items', 'sale_items.item_id', 'inv_items.id')
          .select('sale_items.*', 'mfg_assembly_units.serial_number as serial_number', 'inv_items.name as item_name')
      : [];
    const itemsBySale = {};
    for (const si of saleItems) {
      (itemsBySale[si.sale_id] ||= []).push({
        itemId: si.item_id, itemName: si.item_name || null,
        serialNumber: si.serial_number || null,
        quantity: Number(si.quantity), unitPrice: Number(si.unit_price), lineTotal: Number(si.line_total),
      });
    }
    res.json({
      sales: sales.map(s => ({
        id: s.id, saleNumber: s.sale_number, saleDate: s.sale_date, total: Number(s.total || 0),
        items: itemsBySale[s.id] || [],
      })),
      deliveries: deliveries.map(d => ({
        id: d.id, deliveryNumber: d.delivery_number, scheduledDate: d.scheduled_date,
        delivered: !!d.delivered, deliveredDate: d.delivered_date,
      })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Edit a customer PO (header + lines) ─────────────────────────────────────
// PATCH /customer-purchase-orders/:id. Only fields present in the body
// change. "items", when sent, is the FULL list of lines: lines with an id are
// updated, lines without an id are added, existing lines left out are
// removed. Customer POs are not tied to stock, so nothing here reads or
// changes inventory. line_total and total_value are always recalculated
// here (a client-sent totalValue is ignored). Everything runs in ONE
// transaction.
//
// Sales link to a PO only as a whole (sales.customer_po_id) — there is no
// link from a sale to a specific PO line. A sold unit's product
// (sale_items.item_id) is matched to PO lines through each line's BOM
// product (mfg_boms.product_item_id), so the "can't go below what's already
// sold" rule is checked per product within this PO.
const CPO_STATUSES = ['open', 'late', 'fulfilled', 'closed', 'cancelled'];
const money2 = (n) => Math.round(n * 100) / 100;
const cpoError = (message, httpStatus = 400, code) => Object.assign(new Error(message), { httpStatus, code });

// 'YYYY-MM-DD' -> same string (stored as-is in the DATE column, so no
// timezone shift); anything else -> null.
function parseCpoDate(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? s : null;
}

router.patch('/customer-purchase-orders/:id', async (req, res) => {
  try {
    const b = req.body || {};
    const poId = req.params.id;

    // ── Header validation (no DB writes yet) ──
    const updates = {};
    if (b.poNumber !== undefined) {
      const poNumber = b.poNumber == null ? '' : String(b.poNumber).trim();
      if (!poNumber) return res.status(400).json({ error: 'poNumber cannot be empty' });
      if (poNumber.length > 50) return res.status(400).json({ error: 'poNumber must be 50 characters or fewer' });
      updates.po_number = poNumber;
    }
    if (b.customerId !== undefined) {
      if (!b.customerId) return res.status(400).json({ error: 'customerId cannot be empty' });
      const customer = await req.db('customers').where({ id: b.customerId }).first();
      if (!customer) return res.status(400).json({ error: 'Customer not found' });
      updates.customer_id = b.customerId;
    }
    if (b.orderDate !== undefined) {
      const d = parseCpoDate(b.orderDate);
      if (!d) return res.status(400).json({ error: 'orderDate must be a valid date in YYYY-MM-DD format' });
      updates.order_date = d;
    }
    if (b.deliveryDate !== undefined) {
      if (b.deliveryDate === null || b.deliveryDate === '') updates.delivery_date = null;
      else {
        const d = parseCpoDate(b.deliveryDate);
        if (!d) return res.status(400).json({ error: 'deliveryDate must be a valid date in YYYY-MM-DD format' });
        updates.delivery_date = d;
      }
    }
    if (b.status !== undefined) {
      if (!CPO_STATUSES.includes(b.status)) return res.status(400).json({ error: `status must be one of: ${CPO_STATUSES.join(', ')}` });
      updates.status = b.status;
    }
    if (b.paymentTerms !== undefined) {
      const t = b.paymentTerms == null ? '' : String(b.paymentTerms).trim();
      if (t.length > 200) return res.status(400).json({ error: 'paymentTerms must be 200 characters or fewer' });
      updates.payment_terms = t || null;
    }
    if (b.notes !== undefined) updates.notes = b.notes == null || String(b.notes).trim() === '' ? null : String(b.notes);

    // ── Line validation (shape only; checked against the DB below) ──
    let incoming = null;
    if (b.items !== undefined) {
      if (!Array.isArray(b.items) || !b.items.length) return res.status(400).json({ error: 'At least one line is required' });
      const seenIds = new Set();
      incoming = [];
      for (const [i, line] of b.items.entries()) {
        const n = i + 1;
        if (!line || typeof line !== 'object') return res.status(400).json({ error: `Line ${n} is invalid` });
        if (line.id) {
          if (seenIds.has(line.id)) return res.status(400).json({ error: `Line ${line.id} appears more than once` });
          seenIds.add(line.id);
        }
        const out = { id: line.id || null, n };
        if (line.bomId !== undefined) out.bomId = line.bomId;
        if (line.assemblyQuantity !== undefined) {
          const q = Number(line.assemblyQuantity);
          if (line.assemblyQuantity === null || line.assemblyQuantity === '' || !Number.isFinite(q) || q <= 0) {
            return res.status(400).json({ error: `Line ${n}: assemblyQuantity must be a number greater than 0` });
          }
          out.qty = q;
        }
        if (line.unitPrice !== undefined) {
          if (line.unitPrice === null || line.unitPrice === '') out.unitPrice = null;
          else {
            const p = Number(line.unitPrice);
            if (!Number.isFinite(p) || p < 0) return res.status(400).json({ error: `Line ${n}: unitPrice must be a number 0 or more` });
            out.unitPrice = p;
          }
        }
        if (!out.id) {
          if (!out.bomId) return res.status(400).json({ error: `Line ${n}: each new line must specify a BOM` });
          if (out.qty === undefined) return res.status(400).json({ error: `Line ${n}: assemblyQuantity must be a number greater than 0` });
        }
        incoming.push(out);
      }
    }

    try {
      await req.db.transaction(async (trx) => {
        const po = await trx('customer_purchase_orders').where({ id: poId }).first();
        if (!po) throw cpoError('Purchase order not found', 404);

        if (updates.po_number !== undefined) {
          const dup = await trx('customer_purchase_orders')
            .whereRaw('LOWER(LTRIM(RTRIM(po_number))) = ?', [updates.po_number.toLowerCase()])
            .whereNot({ id: poId }).first();
          if (dup) throw cpoError(`PO number ${updates.po_number} already exists`, 409, 'PO_NUMBER_EXISTS');
        }

        const existing = await trx('customer_purchase_order_items').where({ purchase_order_id: poId });

        if (incoming) {
          const existingById = new Map(existing.map((l) => [l.id, l]));
          const bomCache = new Map();
          const getBom = async (bomId) => {
            if (!bomCache.has(bomId)) bomCache.set(bomId, await trx('mfg_boms').where({ id: bomId }).first() || null);
            return bomCache.get(bomId);
          };

          // Build the final set of lines: { row (existing or null), bomId, itemId, qty, unitPrice }
          const finalLines = [];
          for (const l of incoming) {
            const row = l.id ? existingById.get(l.id) : null;
            if (l.id && !row) throw cpoError(`Line ${l.id} is not on this purchase order`);
            const bomId = l.bomId !== undefined ? l.bomId : row?.bom_id;
            if (!bomId && !(row && row.item_id)) throw cpoError(`Line ${l.n}: each line must specify a BOM`);
            if (bomId && !(await getBom(bomId))) throw cpoError(`BOM ${bomId} not found`);
            const oldQty = row ? Number(row.bom_id ? row.assembly_quantity : row.quantity) : 0;
            finalLines.push({
              row, bomId: bomId || null,
              // Older lines ordered an inventory item directly (item_id, no BOM)
              // — kept as such unless a bomId is now given.
              itemId: bomId ? null : row.item_id,
              qty: l.qty !== undefined ? l.qty : oldQty,
              unitPrice: l.unitPrice !== undefined ? l.unitPrice : (row?.unit_price != null ? Number(row.unit_price) : null),
            });
          }

          // ── Already-sold guard (per product within this PO) ──
          const sales = await trx('sales').where({ customer_po_id: poId }).select('id', 'sale_number');
          if (sales.length) {
            const soldRows = await trx('sale_items').whereIn('sale_id', sales.map((s) => s.id)).select('item_id', 'quantity');
            const soldByProduct = new Map();
            for (const s of soldRows) soldByProduct.set(s.item_id, (soldByProduct.get(s.item_id) || 0) + Number(s.quantity || 0));
            const productOf = async (bomId, itemId) => (bomId ? (await getBom(bomId))?.product_item_id : itemId);
            const qtyByProduct = async (lines, pick) => {
              const m = new Map();
              for (const l of lines) {
                const p = await productOf(...pick(l));
                if (p) m.set(p, (m.get(p) || 0) + Number(pick(l)[2] || 0));
              }
              return m;
            };
            const before = await qtyByProduct(existing, (r) => [r.bom_id, r.item_id, r.bom_id ? r.assembly_quantity : r.quantity]);
            const after = await qtyByProduct(finalLines, (l) => [l.bomId, l.itemId, l.qty]);
            for (const [productId, sold] of soldByProduct) {
              const newQty = after.get(productId) || 0;
              const oldQty = before.get(productId) || 0;
              if (newQty < sold - 1e-9 && newQty < oldQty) {
                const product = await trx('inv_items').where({ id: productId }).select('name').first();
                const name = product?.name || productId;
                throw cpoError(
                  `${sold} of "${name}" has already been sold under this PO (${sales.map((s) => s.sale_number).join(', ')}), `
                  + `so its quantity can't be reduced below ${sold} or its line removed. Header fields and prices can still be changed.`,
                  400, 'BELOW_SOLD_QUANTITY',
                );
              }
            }
          }

          // ── Apply line changes ──
          const keepIds = new Set(finalLines.filter((l) => l.row).map((l) => l.row.id));
          const removeIds = existing.filter((r) => !keepIds.has(r.id)).map((r) => r.id);
          if (removeIds.length) await trx('customer_purchase_order_items').whereIn('id', removeIds).delete();
          for (const l of finalLines) {
            const lineTotal = l.unitPrice != null ? money2(l.qty * l.unitPrice) : null;
            const cols = l.bomId
              ? { bom_id: l.bomId, assembly_quantity: l.qty, item_id: null, quantity: null }
              : { item_id: l.itemId, quantity: l.qty, bom_id: null, assembly_quantity: null };
            // Same price/total storage as POST: 0 is stored as NULL.
            Object.assign(cols, { unit_price: l.unitPrice || null, line_total: lineTotal || null });
            if (l.row) await trx('customer_purchase_order_items').where({ id: l.row.id }).update(cols);
            else {
              await trx('customer_purchase_order_items').insert({
                id: 'cpoi_' + Date.now() + Math.random().toString(36).slice(2, 6),
                purchase_order_id: poId, ...cols,
              });
            }
          }
        }

        // ── Server-side totals (client totalValue ignored) ──
        const lines = await trx('customer_purchase_order_items').where({ purchase_order_id: poId });
        let totalValue = 0;
        for (const l of lines) {
          const qty = Number(l.bom_id ? l.assembly_quantity : l.quantity) || 0;
          const lineTotal = l.unit_price != null ? money2(qty * Number(l.unit_price)) : null;
          const stored = l.line_total != null ? Number(l.line_total) : null;
          if ((lineTotal || null) !== (stored || null)) {
            await trx('customer_purchase_order_items').where({ id: l.id }).update({ line_total: lineTotal || null });
          }
          totalValue += lineTotal || 0;
        }
        await trx('customer_purchase_orders').where({ id: poId }).update({
          ...updates, total_value: money2(totalValue), updated_at: new Date(),
        });
      });
    } catch (e) {
      if (e.httpStatus) return res.status(e.httpStatus).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
      throw e;
    }

    const saved = await req.db('customer_purchase_orders').where({ id: poId }).first();
    const savedItems = await req.db('customer_purchase_order_items').where({ purchase_order_id: poId });
    req.io.to(req.company.slug).emit('crm:customer_po_updated', mapPO(saved));
    res.json({ ...mapPO(saved), items: savedItems.map(mapPOItem) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/customer-purchase-orders/:id', async (req, res) => {
  try {
    await req.db('customer_purchase_order_items').where({ purchase_order_id: req.params.id }).delete();
    await req.db('customer_purchase_orders').where({ id: req.params.id }).delete();
    req.io.to(req.company.slug).emit('crm:customer_po_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;