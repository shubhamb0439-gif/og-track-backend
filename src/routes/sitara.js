const express = require('express');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const config = require('../config');
const { sendEmail } = require('../utils/email');
const router = express.Router();

// ── Row mappers ──────────────────────────────────────────────────────────────
const mapWeaver = (r) => r && ({
  id: r.id, name: r.name, contactName: r.contact_name, phone: r.phone, email: r.email,
  notes: r.notes, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

const mapVendor = (r) => r && ({
  id: r.id, name: r.name, contactName: r.contact_name, phone: r.phone, email: r.email,
  notes: r.notes, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

const mapCustomer = (r) => r && ({
  id: r.id, name: r.name, phone: r.phone, email: r.email, source: r.source, city: r.city,
  addressLine1: r.address_line1, addressLine2: r.address_line2, state: r.state,
  postalCode: r.postal_code, country: r.country,
  bigcommerceCustomerId: r.bigcommerce_customer_id, notes: r.notes,
  createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

const mapProduct = (r) => r && ({
  id: r.id, name: r.name, sku: r.sku, vendorId: r.vendor_id, weaverId: r.weaver_id,
  stock: Number(r.stock || 0), unit: r.unit, bigcommerceProductId: r.bigcommerce_product_id,
  notes: r.notes, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

const mapPO = (r) => r && ({
  id: r.id, poNumber: r.po_number, weaverId: r.weaver_id, status: r.status,
  orderDate: r.order_date, notes: r.notes,
  attachmentUrl: r.attachment_url || null, attachmentName: r.attachment_name || null,
  createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

const mapPOItem = (r) => r && ({
  id: r.id, purchaseOrderId: r.purchase_order_id, productId: r.product_id,
  quantity: Number(r.quantity), unitPrice: Number(r.unit_price), lineTotal: Number(r.line_total || 0),
});

const mapExpense = (r) => r && ({
  id: r.id, vendorId: r.vendor_id, category: r.category, description: r.description,
  amount: Number(r.amount || 0), expenseDate: r.expense_date,
  attachmentUrl: r.attachment_url || null, attachmentName: r.attachment_name || null,
  createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

// customerName/customerCity are flat fields (not nested customer: {...}) —
// simplest for the frontend to render directly without a second lookup.
// Both are null when there's no linked customer (e.g. an order synced before
// the guest-checkout fix) or the caller didn't join sitara_customers in.
const mapOrder = (r) => r && ({
  id: r.id, bigcommerceOrderId: r.bigcommerce_order_id, orderNumber: r.order_number,
  customerId: r.customer_id, customerName: r.customer_name ?? null, customerCity: r.customer_city ?? null,
  // Full contact/shipping details, so a staff member can see exactly who an
  // order belongs to and where it ships without leaving the Orders view —
  // added specifically so the "send confirmation email" action (manual,
  // staff-triggered — no BigCommerce writes, no automatic anything) has
  // what it needs right there, and so address issues are visible at a glance.
  customerEmail: r.customer_email ?? null, customerPhone: r.customer_phone ?? null,
  customerAddressLine1: r.customer_address_line1 ?? null, customerAddressLine2: r.customer_address_line2 ?? null,
  customerState: r.customer_state ?? null, customerPostalCode: r.customer_postal_code ?? null,
  customerCountry: r.customer_country ?? null,
  status: r.status, total: Number(r.total || 0), source: r.source,
  statusChangedAt: r.status_changed_at, flagged: !!r.flagged, notes: r.notes,
  excludedFromReporting: !!r.excluded_from_reporting,
  isStale: isOrderStale(r.status, r.status_changed_at),
  createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

const mapOrderItem = (r) => r && ({
  id: r.id, orderId: r.order_id, productId: r.product_id, productName: r.product_name,
  quantity: Number(r.quantity), unitPrice: Number(r.unit_price), lineTotal: Number(r.line_total || 0),
});

function newId(prefix) {
  return `${prefix}_${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
}

// Base query for reading sitara_orders with the linked customer's name/city
// already joined in — every read path that ends in mapOrder(...) should
// start from this, not a bare db('sitara_orders'), so customerName/customerCity
// are always populated rather than silently null. Writes (insert/update)
// still go through the plain table name directly, not this query.
function ordersQuery(db) {
  return db('sitara_orders')
    .leftJoin('sitara_customers', 'sitara_orders.customer_id', 'sitara_customers.id')
    .select(
      'sitara_orders.*', 'sitara_customers.name as customer_name', 'sitara_customers.city as customer_city',
      'sitara_customers.email as customer_email', 'sitara_customers.phone as customer_phone',
      'sitara_customers.address_line1 as customer_address_line1', 'sitara_customers.address_line2 as customer_address_line2',
      'sitara_customers.state as customer_state', 'sitara_customers.postal_code as customer_postal_code',
      'sitara_customers.country as customer_country'
    );
}

// Mirrors BigCommerce's own order status list — see BC_STATUS_MAP below for
// the human-string -> this-enum mapping used when syncing a BigCommerce order in.
const ORDER_STATUSES = [
  'incomplete', 'pending', 'awaiting_payment', 'awaiting_fulfillment', 'awaiting_shipment',
  'awaiting_pickup', 'partially_shipped', 'shipped', 'completed', 'cancelled', 'declined',
  'refunded', 'partially_refunded', 'disputed', 'manual_verification_required', 'verified',
];

// Statuses that are a final resting state — an order sitting in one of these
// for a long time isn't "stuck", it's just done. Everything else is eligible
// for the stale-order flag below.
const TERMINAL_ORDER_STATUSES = ['completed', 'cancelled', 'declined', 'refunded', 'partially_refunded', 'verified'];

// Computed at READ time (no background poller — see config.js's sitara block
// for why that matters) rather than stored: an order flagged stale today
// should un-flag itself the instant its status actually changes, and a fresh
// read is the simplest way to guarantee that without a job also having to
// remember to clear it.
function isOrderStale(status, statusChangedAt) {
  if (TERMINAL_ORDER_STATUSES.includes(status)) return false;
  const changedAt = statusChangedAt ? new Date(statusChangedAt) : null;
  if (!changedAt) return false;
  const ageMs = Date.now() - changedAt.getTime();
  return ageMs > config.sitara.staleOrderDays * 24 * 60 * 60 * 1000;
}

// ── Weavers ──────────────────────────────────────────────────────────────────
// GET /api/:slug/sitara/weavers?search=... — search matches name/email/phone.
router.get('/weavers', async (req, res) => {
  try {
    let q = req.db('sitara_weavers');
    if (req.query.search) {
      const s = `%${req.query.search}%`;
      q = q.where((qb) => qb.where('name', 'like', s).orWhere('email', 'like', s).orWhere('phone', 'like', s));
    }
    const rows = await q.orderBy('name', 'asc');
    res.json(rows.map(mapWeaver));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/weavers', async (req, res) => {
  try {
    const { name, contactName, phone, email, notes } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const id = newId('weaver');
    await req.db('sitara_weavers').insert({
      id, name, contact_name: contactName || null, phone: phone || null, email: email || null,
      notes: notes || null, created_by: req.user?.userId || null,
    });
    const saved = await req.db('sitara_weavers').where({ id }).first();
    req.io.to(req.company.slug).emit('sitara:weaver_created', mapWeaver(saved));
    res.json(mapWeaver(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/weavers/:id', async (req, res) => {
  try {
    const b = req.body;
    const updates = { updated_at: new Date() };
    if (b.name !== undefined) updates.name = b.name;
    if (b.contactName !== undefined) updates.contact_name = b.contactName;
    if (b.phone !== undefined) updates.phone = b.phone;
    if (b.email !== undefined) updates.email = b.email;
    if (b.notes !== undefined) updates.notes = b.notes;
    await req.db('sitara_weavers').where({ id: req.params.id }).update(updates);
    const saved = await req.db('sitara_weavers').where({ id: req.params.id }).first();
    if (!saved) return res.status(404).json({ error: 'Weaver not found' });
    req.io.to(req.company.slug).emit('sitara:weaver_updated', mapWeaver(saved));
    res.json(mapWeaver(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/weavers/:id', async (req, res) => {
  try {
    await req.db('sitara_weavers').where({ id: req.params.id }).delete();
    req.io.to(req.company.slug).emit('sitara:weaver_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Vendors ──────────────────────────────────────────────────────────────────
// GET /api/:slug/sitara/vendors?search=... — search matches name/email/phone.
router.get('/vendors', async (req, res) => {
  try {
    let q = req.db('sitara_vendors');
    if (req.query.search) {
      const s = `%${req.query.search}%`;
      q = q.where((qb) => qb.where('name', 'like', s).orWhere('email', 'like', s).orWhere('phone', 'like', s));
    }
    const rows = await q.orderBy('name', 'asc');
    res.json(rows.map(mapVendor));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/vendors', async (req, res) => {
  try {
    const { name, contactName, phone, email, notes } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const id = newId('vendor');
    await req.db('sitara_vendors').insert({
      id, name, contact_name: contactName || null, phone: phone || null, email: email || null,
      notes: notes || null, created_by: req.user?.userId || null,
    });
    const saved = await req.db('sitara_vendors').where({ id }).first();
    req.io.to(req.company.slug).emit('sitara:vendor_created', mapVendor(saved));
    res.json(mapVendor(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/vendors/:id', async (req, res) => {
  try {
    const b = req.body;
    const updates = { updated_at: new Date() };
    if (b.name !== undefined) updates.name = b.name;
    if (b.contactName !== undefined) updates.contact_name = b.contactName;
    if (b.phone !== undefined) updates.phone = b.phone;
    if (b.email !== undefined) updates.email = b.email;
    if (b.notes !== undefined) updates.notes = b.notes;
    await req.db('sitara_vendors').where({ id: req.params.id }).update(updates);
    const saved = await req.db('sitara_vendors').where({ id: req.params.id }).first();
    if (!saved) return res.status(404).json({ error: 'Vendor not found' });
    req.io.to(req.company.slug).emit('sitara:vendor_updated', mapVendor(saved));
    res.json(mapVendor(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/vendors/:id', async (req, res) => {
  try {
    await req.db('sitara_vendors').where({ id: req.params.id }).delete();
    req.io.to(req.company.slug).emit('sitara:vendor_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Customers ────────────────────────────────────────────────────────────────
// GET /api/:slug/sitara/customers?search=... — search matches name/email/phone.
router.get('/customers', async (req, res) => {
  try {
    let q = req.db('sitara_customers');
    if (req.query.search) {
      const s = `%${req.query.search}%`;
      q = q.where((qb) => qb.where('name', 'like', s).orWhere('email', 'like', s).orWhere('phone', 'like', s));
    }
    if (req.query.source) q = q.where({ source: req.query.source });
    const rows = await q.orderBy('name', 'asc');
    res.json(rows.map(mapCustomer));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/:slug/sitara/customers/:id — single customer detail (full address
// included) for the "click a customer to see details" view.
router.get('/customers/:id', async (req, res) => {
  try {
    const customer = await req.db('sitara_customers').where({ id: req.params.id }).first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    res.json(mapCustomer(customer));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/sitara/customers
// Body: { name, phone?, email?, source ('bigcommerce'|'whatsapp'|'instagram'|'manual'),
//         city?, addressLine1?, addressLine2?, state?, postalCode?, country?, notes? }
// Manual customer creation — the source dropdown the frontend needs, per the
// spec ("source of customer can vary from whatsapp/instagram/bigcommerce").
// Real BigCommerce customers are upserted separately by the webhook handler
// (Phase 2), not through this endpoint.
router.post('/customers', async (req, res) => {
  try {
    const { name, phone, email, source, city, addressLine1, addressLine2, state, postalCode, country, notes } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const validSource = ['bigcommerce', 'whatsapp', 'instagram', 'manual'].includes(source) ? source : 'manual';
    const id = newId('cust');
    await req.db('sitara_customers').insert({
      id, name, phone: phone || null, email: email || null, source: validSource,
      city: city || null, address_line1: addressLine1 || null, address_line2: addressLine2 || null,
      state: state || null, postal_code: postalCode || null, country: country || null,
      notes: notes || null, created_by: req.user?.userId || null,
    });
    const saved = await req.db('sitara_customers').where({ id }).first();
    req.io.to(req.company.slug).emit('sitara:customer_created', mapCustomer(saved));
    res.json(mapCustomer(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/customers/:id', async (req, res) => {
  try {
    const b = req.body;
    const updates = { updated_at: new Date() };
    if (b.name !== undefined) updates.name = b.name;
    if (b.phone !== undefined) updates.phone = b.phone;
    if (b.email !== undefined) updates.email = b.email;
    if (b.city !== undefined) updates.city = b.city;
    if (b.addressLine1 !== undefined) updates.address_line1 = b.addressLine1;
    if (b.addressLine2 !== undefined) updates.address_line2 = b.addressLine2;
    if (b.state !== undefined) updates.state = b.state;
    if (b.postalCode !== undefined) updates.postal_code = b.postalCode;
    if (b.country !== undefined) updates.country = b.country;
    if (b.notes !== undefined) updates.notes = b.notes;
    await req.db('sitara_customers').where({ id: req.params.id }).update(updates);
    const saved = await req.db('sitara_customers').where({ id: req.params.id }).first();
    if (!saved) return res.status(404).json({ error: 'Customer not found' });
    req.io.to(req.company.slug).emit('sitara:customer_updated', mapCustomer(saved));
    res.json(mapCustomer(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/customers/:id', async (req, res) => {
  try {
    await req.db('sitara_customers').where({ id: req.params.id }).delete();
    req.io.to(req.company.slug).emit('sitara:customer_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Products (inventory) ──────────────────────────────────────────────────────
// GET /api/:slug/sitara/products?search=... — search matches name/sku.
router.get('/products', async (req, res) => {
  try {
    let q = req.db('sitara_products');
    if (req.query.search) {
      const s = `%${req.query.search}%`;
      q = q.where((qb) => qb.where('name', 'like', s).orWhere('sku', 'like', s));
    }
    const rows = await q.orderBy('name', 'asc');
    res.json(rows.map(mapProduct));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/products', async (req, res) => {
  try {
    const { name, sku, vendorId, weaverId, stock, unit, notes } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const id = newId('prod');
    await req.db('sitara_products').insert({
      id, name, sku: sku || null, vendor_id: vendorId || null, weaver_id: weaverId || null,
      stock: Number(stock || 0), unit: unit || 'pcs', notes: notes || null,
      created_by: req.user?.userId || null,
    });
    const saved = await req.db('sitara_products').where({ id }).first();
    req.io.to(req.company.slug).emit('sitara:product_created', mapProduct(saved));
    res.json(mapProduct(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/products/:id', async (req, res) => {
  try {
    const b = req.body;
    const updates = { updated_at: new Date() };
    if (b.name !== undefined) updates.name = b.name;
    if (b.sku !== undefined) updates.sku = b.sku;
    if (b.vendorId !== undefined) updates.vendor_id = b.vendorId;
    if (b.weaverId !== undefined) updates.weaver_id = b.weaverId;
    if (b.stock !== undefined) updates.stock = Number(b.stock);
    if (b.unit !== undefined) updates.unit = b.unit;
    if (b.notes !== undefined) updates.notes = b.notes;
    await req.db('sitara_products').where({ id: req.params.id }).update(updates);
    const saved = await req.db('sitara_products').where({ id: req.params.id }).first();
    if (!saved) return res.status(404).json({ error: 'Product not found' });
    req.io.to(req.company.slug).emit('sitara:product_updated', mapProduct(saved));
    res.json(mapProduct(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/products/:id', async (req, res) => {
  try {
    await req.db('sitara_products').where({ id: req.params.id }).delete();
    req.io.to(req.company.slug).emit('sitara:product_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Purchase orders (weaver-linked — stock is bought FROM weavers; vendors
// are for other business expenses, see sitara_expenses below) ────────────────
async function nextPoNumber(db) {
  const last = await db('sitara_purchase_orders').orderBy('created_at', 'desc').first();
  if (!last || !last.po_number) return 'SPO-0001';
  const match = last.po_number.match(/(\d+)$/);
  const next = match ? parseInt(match[1], 10) + 1 : 1;
  return 'SPO-' + String(next).padStart(4, '0');
}

// GET /api/:slug/sitara/purchase-orders?search=...&status=...&weaverId=...
router.get('/purchase-orders', async (req, res) => {
  try {
    let q = req.db('sitara_purchase_orders');
    if (req.query.search) q = q.where('po_number', 'like', `%${req.query.search}%`);
    if (req.query.status) q = q.where({ status: req.query.status });
    if (req.query.weaverId) q = q.where({ weaver_id: req.query.weaverId });
    const rows = await q.orderBy('order_date', 'desc');
    res.json(rows.map(mapPO));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/purchase-orders/:id', async (req, res) => {
  try {
    const po = await req.db('sitara_purchase_orders').where({ id: req.params.id }).first();
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    const items = await req.db('sitara_purchase_order_items').where({ purchase_order_id: req.params.id });
    res.json({ ...mapPO(po), items: items.map(mapPOItem) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/sitara/purchase-orders
// Body: { weaverId, orderDate?, notes?, attachmentUrl?, attachmentName?, items: [{ productId, quantity, unitPrice }] }
// The "manual Add Purchase button" the spec explicitly asks for — every
// purchase order here is created this way, there's no separate auto-generated
// path (unlike sitara_orders, which BigCommerce also feeds in Phase 2).
// attachmentUrl/attachmentName: a supporting document/photo already uploaded
// via the existing generic POST /api/:slug/upload endpoint — same pattern as
// expenses' own attachment above.
router.post('/purchase-orders', async (req, res) => {
  try {
    const { weaverId, orderDate, notes, attachmentUrl, attachmentName, items } = req.body;
    if (!weaverId) return res.status(400).json({ error: 'weaverId is required' });
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'At least one item is required' });
    const weaver = await req.db('sitara_weavers').where({ id: weaverId }).first();
    if (!weaver) return res.status(400).json({ error: 'Weaver not found' });

    const id = newId('spo');
    const poNumber = await nextPoNumber(req.db);
    await req.db('sitara_purchase_orders').insert({
      id, po_number: poNumber, weaver_id: weaverId, order_date: orderDate || new Date(),
      notes: notes || null, attachment_url: attachmentUrl || null, attachment_name: attachmentName || null,
      created_by: req.user?.userId || null,
    });
    for (const item of items) {
      const lineTotal = Number(item.quantity) * Number(item.unitPrice || 0);
      await req.db('sitara_purchase_order_items').insert({
        id: newId('spoi'), purchase_order_id: id, product_id: item.productId,
        quantity: item.quantity, unit_price: item.unitPrice || 0, line_total: lineTotal,
      });
    }
    const saved = await req.db('sitara_purchase_orders').where({ id }).first();
    const savedItems = await req.db('sitara_purchase_order_items').where({ purchase_order_id: id });
    req.io.to(req.company.slug).emit('sitara:po_created', mapPO(saved));
    res.json({ ...mapPO(saved), items: savedItems.map(mapPOItem) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/purchase-orders/:id', async (req, res) => {
  try {
    const b = req.body;
    const updates = { updated_at: new Date() };
    if (b.status !== undefined) updates.status = b.status;
    if (b.notes !== undefined) updates.notes = b.notes;
    if (b.attachmentUrl !== undefined) updates.attachment_url = b.attachmentUrl;
    if (b.attachmentName !== undefined) updates.attachment_name = b.attachmentName;
    await req.db('sitara_purchase_orders').where({ id: req.params.id }).update(updates);
    const saved = await req.db('sitara_purchase_orders').where({ id: req.params.id }).first();
    if (!saved) return res.status(404).json({ error: 'Purchase order not found' });
    req.io.to(req.company.slug).emit('sitara:po_updated', mapPO(saved));
    res.json(mapPO(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/purchase-orders/:id', async (req, res) => {
  try {
    await req.db('sitara_purchase_order_items').where({ purchase_order_id: req.params.id }).delete();
    await req.db('sitara_purchase_orders').where({ id: req.params.id }).delete();
    req.io.to(req.company.slug).emit('sitara:po_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Expenses (vendor-linked — electricity, rent, or any other business
// expense; lives under the frontend's "Business" section alongside Orders
// and Razorpay, but has nothing to do with the BigCommerce sync itself) ──────
// GET /api/:slug/sitara/expenses?search=...&category=...&vendorId=...
router.get('/expenses', async (req, res) => {
  try {
    let q = req.db('sitara_expenses');
    if (req.query.search) {
      const s = `%${req.query.search}%`;
      q = q.where((qb) => qb.where('category', 'like', s).orWhere('description', 'like', s));
    }
    if (req.query.category) q = q.where({ category: req.query.category });
    if (req.query.vendorId) q = q.where({ vendor_id: req.query.vendorId });
    const rows = await q.orderBy('expense_date', 'desc');
    res.json(rows.map(mapExpense));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/sitara/expenses
// Body: { vendorId, category, description?, amount, expenseDate?, attachmentUrl?, attachmentName? }
// attachmentUrl/attachmentName are a bill/invoice photo or PDF already
// uploaded via the existing generic POST /api/:slug/upload endpoint (Azure
// Blob Storage) — this route just stores the resulting URL, same two-step
// shape as the existing company-logo/profile-picture upload convention.
router.post('/expenses', async (req, res) => {
  try {
    const { vendorId, category, description, amount, expenseDate, attachmentUrl, attachmentName } = req.body;
    if (!vendorId) return res.status(400).json({ error: 'vendorId is required' });
    if (!category) return res.status(400).json({ error: 'category is required' });
    if (amount === undefined || amount === null || isNaN(Number(amount))) {
      return res.status(400).json({ error: 'amount is required' });
    }
    const vendor = await req.db('sitara_vendors').where({ id: vendorId }).first();
    if (!vendor) return res.status(400).json({ error: 'Vendor not found' });

    const id = newId('exp');
    await req.db('sitara_expenses').insert({
      id, vendor_id: vendorId, category, description: description || null,
      amount: Number(amount), expense_date: expenseDate || new Date(),
      attachment_url: attachmentUrl || null, attachment_name: attachmentName || null,
      created_by: req.user?.userId || null,
    });
    const saved = await req.db('sitara_expenses').where({ id }).first();
    req.io.to(req.company.slug).emit('sitara:expense_created', mapExpense(saved));
    res.json(mapExpense(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/expenses/:id', async (req, res) => {
  try {
    const b = req.body;
    const updates = { updated_at: new Date() };
    if (b.vendorId !== undefined) updates.vendor_id = b.vendorId;
    if (b.category !== undefined) updates.category = b.category;
    if (b.description !== undefined) updates.description = b.description;
    if (b.amount !== undefined) updates.amount = Number(b.amount);
    if (b.expenseDate !== undefined) updates.expense_date = b.expenseDate;
    if (b.attachmentUrl !== undefined) updates.attachment_url = b.attachmentUrl;
    if (b.attachmentName !== undefined) updates.attachment_name = b.attachmentName;
    await req.db('sitara_expenses').where({ id: req.params.id }).update(updates);
    const saved = await req.db('sitara_expenses').where({ id: req.params.id }).first();
    if (!saved) return res.status(404).json({ error: 'Expense not found' });
    req.io.to(req.company.slug).emit('sitara:expense_updated', mapExpense(saved));
    res.json(mapExpense(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/expenses/:id', async (req, res) => {
  try {
    await req.db('sitara_expenses').where({ id: req.params.id }).delete();
    req.io.to(req.company.slug).emit('sitara:expense_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Orders (BigCommerce-fed in Phase 2 + manual entry) ────────────────────────

// BigCommerce's own order status strings (its Order Statuses reference) ->
// this table's snake_case enum. Verify this list against a real webhook
// payload once BigCommerce is actually wired up — mapped from documented
// status names, not yet confirmed against this specific store's live data.
const BC_STATUS_MAP = {
  'Incomplete': 'incomplete',
  'Pending': 'pending',
  'Awaiting Payment': 'awaiting_payment',
  'Awaiting Fulfillment': 'awaiting_fulfillment',
  'Awaiting Shipment': 'awaiting_shipment',
  'Awaiting Pickup': 'awaiting_pickup',
  'Partially Shipped': 'partially_shipped',
  'Shipped': 'shipped',
  'Completed': 'completed',
  'Cancelled': 'cancelled',
  'Declined': 'declined',
  'Refunded': 'refunded',
  'Partially Refunded': 'partially_refunded',
  'Disputed': 'disputed',
  'Manual Verification Required': 'manual_verification_required',
  'Verified': 'verified',
};
function mapBigCommerceStatus(bcStatus) {
  return BC_STATUS_MAP[bcStatus] || 'awaiting_fulfillment';
}

function bigcommerceApiHeaders() {
  return { 'X-Auth-Token': config.bigcommerce.accessToken, Accept: 'application/json' };
}

async function fetchBigCommerceOrder(orderId) {
  const res = await fetch(`https://api.bigcommerce.com/stores/${config.bigcommerce.storeHash}/v2/orders/${orderId}`, {
    headers: bigcommerceApiHeaders(),
  });
  if (!res.ok) throw new Error(`BigCommerce order fetch failed (${res.status})`);
  return res.json();
}

async function fetchBigCommerceOrderProducts(orderId) {
  const res = await fetch(`https://api.bigcommerce.com/stores/${config.bigcommerce.storeHash}/v2/orders/${orderId}/products`, {
    headers: bigcommerceApiHeaders(),
  });
  if (!res.ok) throw new Error(`BigCommerce order products fetch failed (${res.status})`);
  return res.json();
}

/**
 * Pulls one order (by its BigCommerce id) from BigCommerce's API and
 * upserts it into sitara_orders/sitara_order_items. Called from the webhook
 * on both order/created and order/statusUpdated — always re-fetches the
 * full order rather than trusting webhook payload fields, since the
 * webhook body itself only carries the id, not the order contents.
 */
async function syncBigCommerceOrder(db, io, companySlug, bcOrderId) {
  const bcOrder = await fetchBigCommerceOrder(bcOrderId);
  const bcProducts = await fetchBigCommerceOrderProducts(bcOrderId);
  const mappedStatus = mapBigCommerceStatus(bcOrder.status);

  // Match/create the customer. BigCommerce uses customer_id === 0 for a
  // GUEST checkout (not "no customer") — confirmed live: a real order had
  // customer_id: 0 but full name/email sitting right in billing_address.
  // 0 is falsy in JS, so a plain `if (bcOrder.customer_id)` check silently
  // skipped customer creation for every guest order — that was the bug.
  // Registered customers key off bigcommerce_customer_id; guests (no real BC
  // customer id to key off) key off email instead, so repeat guest orders
  // from the same email still link to one customer record.
  let customerId = null;
  const billing = bcOrder.billing_address || {};
  const customerName = [billing.first_name, billing.last_name].filter(Boolean).join(' ').trim();
  const bcCustomerId = bcOrder.customer_id ? String(bcOrder.customer_id) : null;

  if (bcCustomerId || billing.email || customerName) {
    let customer = bcCustomerId
      ? await db('sitara_customers').where({ bigcommerce_customer_id: bcCustomerId }).first()
      : (billing.email ? await db('sitara_customers').where({ email: billing.email, source: 'bigcommerce' }).first() : null);
    if (!customer) {
      const id = newId('cust');
      await db('sitara_customers').insert({
        id,
        name: customerName || (bcCustomerId ? `Customer ${bcCustomerId}` : 'Guest'),
        phone: billing.phone || null,
        email: billing.email || null,
        source: 'bigcommerce',
        city: billing.city || null,
        address_line1: billing.street_1 || null,
        address_line2: billing.street_2 || null,
        state: billing.state || null,
        postal_code: billing.zip || null,
        country: billing.country || null,
        bigcommerce_customer_id: bcCustomerId,
      });
      customer = await db('sitara_customers').where({ id }).first();
    } else if (!customer.address_line1 && billing.street_1) {
      // Opportunistic backfill: this customer existed before address fields
      // did (or from an order that never had a billing address). We already
      // have the current order's billing address in hand here at zero extra
      // API cost, so use it rather than leaving the field permanently null.
      await db('sitara_customers').where({ id: customer.id }).update({
        address_line1: billing.street_1 || null, address_line2: billing.street_2 || null,
        state: billing.state || null, postal_code: billing.zip || null, country: billing.country || null,
        updated_at: new Date(),
      });
      customer = await db('sitara_customers').where({ id: customer.id }).first();
    }
    customerId = customer.id;
  }

  const existing = await db('sitara_orders').where({ bigcommerce_order_id: String(bcOrderId) }).first();
  const statusChanged = !existing || existing.status !== mappedStatus;

  // BigCommerce's own order date — without this, created_at defaults to
  // whenever THIS sync happened (webhook fire, or backfill run), not the
  // real order date. That silently broke "Sales This Month" (and any other
  // date-based grouping): a backfilled year of historical orders all landed
  // with a created_at of "today", making "this month" == "all time".
  const realOrderDate = bcOrder.date_created ? new Date(bcOrder.date_created) : new Date();

  // bigcommerce_deleted tracking DISABLED 2026-10-12 — live-confirmed
  // BigCommerce's own is_deleted field is not a reliable signal (a
  // completely normal, long-fulfilled order also returned is_deleted:
  // true) — never set it from here until a real signal is found; see
  // refreshBigCommerceDeletedFlag's own comment for the full story.

  let orderId = existing?.id;
  if (!existing) {
    orderId = newId('sord');
    await db('sitara_orders').insert({
      id: orderId, bigcommerce_order_id: String(bcOrderId), order_number: `BC-${bcOrderId}`,
      customer_id: customerId, status: mappedStatus, total: Number(bcOrder.total_inc_tax || 0),
      source: 'bigcommerce', status_changed_at: new Date(), created_at: realOrderDate,
    });
  } else {
    await db('sitara_orders').where({ id: orderId }).update({
      customer_id: customerId, status: mappedStatus, total: Number(bcOrder.total_inc_tax || 0),
      status_changed_at: statusChanged ? new Date() : existing.status_changed_at,
      flagged: statusChanged ? 0 : existing.flagged,
      created_at: realOrderDate, updated_at: new Date(),
    });
    await db('sitara_order_items').where({ order_id: orderId }).delete();
  }

  for (const p of (bcProducts || [])) {
    // BigCommerce product names can contain HTML (confirmed live:
    // "Moonlit  <em>Jamdani</em>") — strip it before storing.
    const cleanName = String(p.name || '').replace(/<[^>]+>/g, '').trim() || 'Item';

    // Match/create the catalog product by BigCommerce's product id. Starts
    // at stock: 0 — this only ever discovers a product THROUGH an order, it
    // has no way to know the product's actual current stock (a real
    // catalog/inventory sync from BigCommerce is still out of scope) —
    // correct it manually in Stocks > Inventory once you notice it appear.
    let productId = null;
    if (p.product_id) {
      const bcProductId = String(p.product_id);
      let product = await db('sitara_products').where({ bigcommerce_product_id: bcProductId }).first();
      if (!product) {
        const id = newId('prod');
        await db('sitara_products').insert({
          id, name: cleanName, sku: p.sku || null, stock: 0, unit: 'pcs',
          bigcommerce_product_id: bcProductId,
        });
        product = await db('sitara_products').where({ id }).first();
      }
      productId = product.id;

      // Decrement stock ONLY the first time this order is ever synced — a
      // status-update webhook re-syncs the SAME order later (that's the
      // `existing` branch above, which already deleted+will re-insert these
      // same order_items), so gating on `!existing` here is what stops a
      // second webhook for the same order from decrementing stock twice.
      if (!existing) {
        await db('sitara_products').where({ id: productId }).decrement('stock', Number(p.quantity || 1));
      }
    }

    await db('sitara_order_items').insert({
      id: newId('soi'), order_id: orderId, product_id: productId,
      product_name: cleanName, quantity: Number(p.quantity || 1),
      unit_price: Number(p.price_inc_tax || 0), line_total: Number(p.total_inc_tax || 0),
    });
  }

  const saved = await ordersQuery(db).where({ 'sitara_orders.id': orderId }).first();
  io.to(companySlug).emit(existing ? 'sitara:order_updated' : 'sitara:order_created', mapOrder(saved));
}

function verifyBigCommerceWebhook(req) {
  if (!config.bigcommerce.webhookSecret) {
    console.warn('[sitara] BIGCOMMERCE_WEBHOOK_SECRET not set — skipping webhook verification.');
    return true;
  }
  const provided = req.headers['x-sitara-webhook-secret'];
  if (!provided) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(config.bigcommerce.webhookSecret));
  } catch {
    return false; // length mismatch etc. — definitely not a match
  }
}

// POST /api/:slug/sitara/bigcommerce/webhook
// BigCommerce doesn't sign webhook bodies with a computed HMAC — its real
// mechanism is a custom header attached when the webhook subscription is
// created (BigCommerce V3 Webhooks API's "headers" field). Create the
// subscription with a header named exactly X-Sitara-Webhook-Secret, value =
// whatever BIGCOMMERCE_WEBHOOK_SECRET is set to.
router.post('/bigcommerce/webhook', async (req, res) => {
  res.sendStatus(200); // ack fast — same reasoning as the WhatsApp webhook
  try {
    if (!config.bigcommerce.enabled) return;
    if (!verifyBigCommerceWebhook(req)) {
      console.error('[sitara] rejected a BigCommerce webhook POST with an invalid/missing secret header.');
      return;
    }
    const { scope, data } = req.body || {};
    if (!scope || !data?.id) return;
    if (scope.startsWith('store/order/')) {
      await syncBigCommerceOrder(req.db, req.io, req.company.slug, data.id);
    }
  } catch (e) {
    console.error('[sitara] BigCommerce webhook processing failed:', e);
  }
});

// GET /api/:slug/sitara/bigcommerce/debug/:orderId — returns BigCommerce's
// RAW order + line-items response, unmodified. Temporary diagnostic only
// (not referenced by any other code), used to fix field-mapping bugs
// against real data instead of guessing from documentation — remove once
// the mapping issues are resolved and confirmed correct.
router.get('/bigcommerce/debug/:orderId', async (req, res) => {
  if (!config.bigcommerce.enabled) return res.status(503).json({ error: 'BigCommerce is not configured.' });
  try {
    const order = await fetchBigCommerceOrder(req.params.orderId);
    const products = await fetchBigCommerceOrderProducts(req.params.orderId);
    res.json({ order, products });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

async function listAllBigCommerceOrderIds() {
  const ids = [];
  let page = 1;
  const limit = 250;
  for (;;) {
    const res = await fetch(
      `https://api.bigcommerce.com/stores/${config.bigcommerce.storeHash}/v2/orders?limit=${limit}&page=${page}`,
      { headers: bigcommerceApiHeaders() }
    );
    if (res.status === 204) break; // BigCommerce returns 204 (no body) past the last page
    if (!res.ok) throw new Error(`BigCommerce order list failed (${res.status}): ${await res.text()}`);
    const orders = await res.json();
    if (!orders.length) break;
    orders.forEach((o) => ids.push(o.id));
    if (orders.length < limit) break;
    page += 1;
  }
  return ids;
}

// In-memory only (one entry per company slug) — this is a rare, one-off
// admin operation, not a real job queue; a server restart losing progress
// mid-backfill is fine, just re-run it (syncBigCommerceOrder upserts, so a
// partial re-run never double-counts).
const backfillStatus = new Map();

// POST /api/:slug/sitara/bigcommerce/backfill
// One-time (or re-runnable) catch-up for orders that existed in BigCommerce
// BEFORE the webhooks were created — those only fire for new events going
// forward. Reuses syncBigCommerceOrder. Fire-and-forget: acks immediately
// and runs in the background (same "ack fast, process after" pattern as the
// webhook above) — a real store's order history can easily take longer than
// any HTTP client's own timeout (confirmed live: Postman's cloud agent caps
// at 30s). Poll GET /bigcommerce/backfill/status for progress instead.
router.post('/bigcommerce/backfill', async (req, res) => {
  if (!config.bigcommerce.enabled) return res.status(503).json({ error: 'BigCommerce is not configured.' });
  const slug = req.company.slug;
  if (backfillStatus.get(slug)?.status === 'running') {
    return res.status(409).json({ error: 'A backfill is already running for this company — check GET /bigcommerce/backfill/status.' });
  }
  backfillStatus.set(slug, { status: 'running', startedAt: new Date() });
  res.json({ started: true, message: 'Running in the background — poll GET /bigcommerce/backfill/status for progress.' });

  const db = req.db;
  const io = req.io;
  (async () => {
    try {
      const orderIds = await listAllBigCommerceOrderIds();
      let succeeded = 0;
      const failures = [];
      for (const id of orderIds) {
        try {
          await syncBigCommerceOrder(db, io, slug, id);
          succeeded += 1;
        } catch (e) {
          failures.push({ id, error: e.message });
        }
      }
      backfillStatus.set(slug, { status: 'completed', totalFound: orderIds.length, succeeded, failed: failures.length, failures, finishedAt: new Date() });
    } catch (e) {
      backfillStatus.set(slug, { status: 'failed', error: e.message, finishedAt: new Date() });
    }
  })();
});

router.get('/bigcommerce/backfill/status', (req, res) => {
  res.json(backfillStatus.get(req.company.slug) || { status: 'never_run' });
});

// ── Shopify (second order source, same company) ───────────────────────────────
// Sitara ran on Shopify before migrating to BigCommerce, and is being
// reconnected as a SECOND live order source alongside it — same
// sitara_orders/sitara_order_items/sitara_customers tables, source: 'shopify',
// its own shopify_order_id/shopify_customer_id/shopify_product_id id columns
// (patch_20_sitara_shopify_ids.sql) so neither source's ids collide with the
// other's. Razorpay is confirmed to be the SAME account behind Shopify
// checkout too, so no separate reconciliation logic is needed there — once an
// order lands here with a real total/created_at, matchRazorpayPaymentToOrder's
// existing customer+amount and amount+time-proximity fallbacks already work
// regardless of source.

// Mirrors BC_STATUS_MAP's role: Shopify splits status across TWO fields
// (financial_status + fulfillment_status, plus a separate cancelled_at) where
// BigCommerce uses one string — folded into the SAME ORDER_STATUSES enum so
// the Orders view displays consistently no matter which source an order came
// from.
function mapShopifyStatus(order) {
  if (order.cancelled_at) return 'cancelled';
  const fin = order.financial_status;
  const ful = order.fulfillment_status;
  if (fin === 'refunded') return 'refunded';
  if (fin === 'partially_refunded') return 'partially_refunded';
  if (fin === 'voided') return 'declined';
  if (fin === 'pending' || fin === 'authorized') return 'awaiting_payment';
  if (fin === 'paid' || fin === 'partially_paid') {
    if (ful === 'fulfilled') return 'completed';
    if (ful === 'partial') return 'partially_shipped';
    return 'awaiting_fulfillment';
  }
  return 'awaiting_fulfillment';
}

function shopifyApiHeaders() {
  return { 'X-Shopify-Access-Token': config.shopify.adminApiToken, 'Content-Type': 'application/json' };
}

async function fetchShopifyOrder(shopifyOrderId) {
  const res = await fetch(
    `https://${config.shopify.shopDomain}/admin/api/${config.shopify.apiVersion}/orders/${shopifyOrderId}.json`,
    { headers: shopifyApiHeaders() }
  );
  if (!res.ok) throw new Error(`Shopify order fetch failed (${res.status}): ${await res.text()}`);
  return (await res.json()).order;
}

// Shopify's line_item.price is PER UNIT and tax-inclusive only when the
// order itself has taxes_included: true — otherwise it's tax-exclusive and
// the line's own tax_lines need adding back in. Returns {unitPrice, lineTotal}
// both tax-inclusive, matching BigCommerce's price_inc_tax/total_inc_tax
// convention so unit_price/line_total mean the same thing regardless of source.
function shopifyLineItemInclTax(lineItem, order) {
  const qty = Number(lineItem.quantity || 1);
  const baseLineTotal = Number(lineItem.price || 0) * qty;
  const taxSum = (lineItem.tax_lines || []).reduce((s, t) => s + Number(t.price || 0), 0);
  const lineTotal = order.taxes_included ? baseLineTotal : baseLineTotal + taxSum;
  return { unitPrice: qty > 0 ? lineTotal / qty : lineTotal, lineTotal };
}

/**
 * Upserts one Shopify order (the FULL order object — Shopify's webhooks send
 * the whole order inline, unlike BigCommerce's id-only webhook, so no
 * follow-up fetch is needed there; the backfill path below fetches first and
 * passes the result in here the same way). Mirrors syncBigCommerceOrder's
 * exact shape: guest-vs-registered customer handling, real order date
 * preservation, stock decrement only on first sync, items replaced on
 * re-sync.
 */
async function syncShopifyOrder(db, io, companySlug, order) {
  const mappedStatus = mapShopifyStatus(order);

  // Shopify orders almost always carry billing_address even for a guest
  // checkout (no customer account) — same "name/email lives on the address,
  // not just on a linked customer record" situation BigCommerce's guest
  // orders have. Registered customers key off shopify_customer_id; guests
  // key off email instead, so repeat guest orders from the same email still
  // link to one customer record.
  let customerId = null;
  const billing = order.billing_address || order.shipping_address || {};
  const customerName = [billing.first_name, billing.last_name].filter(Boolean).join(' ').trim();
  const shopifyCustomerId = order.customer?.id ? String(order.customer.id) : null;
  const customerEmail = order.email || order.contact_email || billing.email || null;

  if (shopifyCustomerId || customerEmail || customerName) {
    let customer = shopifyCustomerId
      ? await db('sitara_customers').where({ shopify_customer_id: shopifyCustomerId }).first()
      : (customerEmail ? await db('sitara_customers').where({ email: customerEmail, source: 'shopify' }).first() : null);
    if (!customer) {
      const id = newId('cust');
      await db('sitara_customers').insert({
        id,
        name: customerName || (shopifyCustomerId ? `Customer ${shopifyCustomerId}` : 'Guest'),
        phone: billing.phone || null,
        email: customerEmail,
        source: 'shopify',
        city: billing.city || null,
        address_line1: billing.address1 || null,
        address_line2: billing.address2 || null,
        state: billing.province || null,
        postal_code: billing.zip || null,
        country: billing.country || null,
        shopify_customer_id: shopifyCustomerId,
      });
      customer = await db('sitara_customers').where({ id }).first();
    } else if (!customer.address_line1 && billing.address1) {
      await db('sitara_customers').where({ id: customer.id }).update({
        address_line1: billing.address1 || null, address_line2: billing.address2 || null,
        state: billing.province || null, postal_code: billing.zip || null, country: billing.country || null,
        updated_at: new Date(),
      });
      customer = await db('sitara_customers').where({ id: customer.id }).first();
    }
    customerId = customer.id;
  }

  const existing = await db('sitara_orders').where({ shopify_order_id: String(order.id) }).first();
  const statusChanged = !existing || existing.status !== mappedStatus;
  const realOrderDate = order.created_at ? new Date(order.created_at) : new Date();

  let orderId = existing?.id;
  if (!existing) {
    orderId = newId('sord');
    await db('sitara_orders').insert({
      id: orderId, shopify_order_id: String(order.id), order_number: `SH-${order.order_number || order.id}`,
      customer_id: customerId, status: mappedStatus, total: Number(order.total_price || 0),
      source: 'shopify', status_changed_at: new Date(), created_at: realOrderDate,
    });
  } else {
    await db('sitara_orders').where({ id: orderId }).update({
      customer_id: customerId, status: mappedStatus, total: Number(order.total_price || 0),
      status_changed_at: statusChanged ? new Date() : existing.status_changed_at,
      flagged: statusChanged ? 0 : existing.flagged,
      created_at: realOrderDate, updated_at: new Date(),
    });
    await db('sitara_order_items').where({ order_id: orderId }).delete();
  }

  for (const li of (order.line_items || [])) {
    const cleanName = String(li.name || li.title || 'Item').trim();
    const { unitPrice, lineTotal } = shopifyLineItemInclTax(li, order);

    let productId = null;
    if (li.product_id) {
      const shopifyProductId = String(li.product_id);
      let product = await db('sitara_products').where({ shopify_product_id: shopifyProductId }).first();
      if (!product) {
        const id = newId('prod');
        await db('sitara_products').insert({
          id, name: cleanName, sku: li.sku || null, stock: 0, unit: 'pcs',
          shopify_product_id: shopifyProductId,
        });
        product = await db('sitara_products').where({ id }).first();
      }
      productId = product.id;

      // Same "only decrement on first sync" guard as BigCommerce — a
      // status-update webhook re-syncs the SAME order later (the `existing`
      // branch above), which would otherwise double-decrement stock.
      if (!existing) {
        await db('sitara_products').where({ id: productId }).decrement('stock', Number(li.quantity || 1));
      }
    }

    await db('sitara_order_items').insert({
      id: newId('soi'), order_id: orderId, product_id: productId,
      product_name: cleanName, quantity: Number(li.quantity || 1),
      unit_price: unitPrice, line_total: lineTotal,
    });
  }

  const saved = await ordersQuery(db).where({ 'sitara_orders.id': orderId }).first();
  io.to(companySlug).emit(existing ? 'sitara:order_updated' : 'sitara:order_created', mapOrder(saved));
}

// Shopify signs every webhook with a computed HMAC-SHA256 of the RAW request
// body (base64-encoded), using the app's Client Secret — config.shopify.
// webhookSecret already holds that same value (see config.js's comment).
function verifyShopifyWebhook(req) {
  if (!config.shopify.webhookSecret) {
    console.warn('[sitara] SHOPIFY_WEBHOOK_SECRET not set — skipping webhook verification.');
    return true;
  }
  const provided = req.headers['x-shopify-hmac-sha256'];
  if (!provided || !req.rawBody) return false;
  const computed = crypto.createHmac('sha256', config.shopify.webhookSecret).update(req.rawBody).digest('base64');
  try {
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(computed));
  } catch {
    return false; // length mismatch etc. — definitely not a match
  }
}

// POST /api/:slug/sitara/shopify/webhook
// Register this URL for topics orders/create, orders/updated, orders/
// cancelled, orders/fulfilled (via Shopify's Settings > Notifications >
// Webhooks, or POST /admin/api/{version}/webhooks.json) — all four are
// handled identically here (just re-sync from whatever payload arrived),
// same as how BigCommerce's webhook treats any store/order/* scope the same.
router.post('/shopify/webhook', async (req, res) => {
  res.sendStatus(200); // ack fast — same reasoning as the WhatsApp/BigCommerce webhooks
  try {
    if (!config.shopify.enabled) return;
    if (!verifyShopifyWebhook(req)) {
      console.error('[sitara] rejected a Shopify webhook POST with an invalid/missing HMAC.');
      return;
    }
    const topic = req.headers['x-shopify-topic'];
    if (!topic || !topic.startsWith('orders/')) return;
    const order = req.body;
    if (!order?.id) return;
    await syncShopifyOrder(req.db, req.io, req.company.slug, order);
  } catch (e) {
    console.error('[sitara] Shopify webhook processing failed:', e);
  }
});

// GET /api/:slug/sitara/shopify/debug/:orderId — same temporary-diagnostic
// role as the BigCommerce debug route above: raw Shopify order payload,
// unmodified, for fixing field-mapping issues against real data.
router.get('/shopify/debug/:orderId', async (req, res) => {
  if (!config.shopify.enabled) return res.status(503).json({ error: 'Shopify is not configured.' });
  try {
    const order = await fetchShopifyOrder(req.params.orderId);
    res.json({ order });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Shopify's REST order list is cursor-paginated (a `Link` response header
// with rel="next"), unlike BigCommerce's page-number pagination — this walks
// that cursor to collect every order id for the one-time backfill below.
async function listAllShopifyOrderIds() {
  const ids = [];
  let url = `https://${config.shopify.shopDomain}/admin/api/${config.shopify.apiVersion}/orders.json?limit=250&status=any`;
  for (;;) {
    const res = await fetch(url, { headers: shopifyApiHeaders() });
    if (!res.ok) throw new Error(`Shopify order list failed (${res.status}): ${await res.text()}`);
    const page = await res.json();
    (page.orders || []).forEach((o) => ids.push(o.id));
    const link = res.headers.get('link') || '';
    const nextMatch = link.match(/<([^>]+)>;\s*rel="next"/);
    if (!nextMatch) break;
    url = nextMatch[1];
  }
  return ids;
}

const shopifyBackfillStatus = new Map(); // one entry per company slug, same in-memory convention as backfillStatus above

// POST /api/:slug/sitara/shopify/backfill — one-time (or re-runnable)
// catch-up for orders that existed before the webhooks were created. Fire-
// and-forget, same pattern as the BigCommerce backfill — poll GET
// /shopify/backfill/status for progress.
router.post('/shopify/backfill', async (req, res) => {
  if (!config.shopify.enabled) return res.status(503).json({ error: 'Shopify is not configured.' });
  const slug = req.company.slug;
  if (shopifyBackfillStatus.get(slug)?.status === 'running') {
    return res.status(409).json({ error: 'A backfill is already running for this company — check GET /shopify/backfill/status.' });
  }
  shopifyBackfillStatus.set(slug, { status: 'running', startedAt: new Date() });
  res.json({ started: true, message: 'Running in the background — poll GET /shopify/backfill/status for progress.' });

  const db = req.db;
  const io = req.io;
  (async () => {
    try {
      const orderIds = await listAllShopifyOrderIds();
      let succeeded = 0;
      const failures = [];
      for (const id of orderIds) {
        try {
          const order = await fetchShopifyOrder(id);
          await syncShopifyOrder(db, io, slug, order);
          succeeded += 1;
        } catch (e) {
          failures.push({ id, error: e.message });
        }
      }
      shopifyBackfillStatus.set(slug, { status: 'completed', totalFound: orderIds.length, succeeded, failed: failures.length, failures, finishedAt: new Date() });
    } catch (e) {
      shopifyBackfillStatus.set(slug, { status: 'failed', error: e.message, finishedAt: new Date() });
    }
  })();
});

router.get('/shopify/backfill/status', (req, res) => {
  res.json(shopifyBackfillStatus.get(req.company.slug) || { status: 'never_run' });
});

// ── Razorpay reconciliation ───────────────────────────────────────────────────
// Razorpay is the payment gateway already sitting behind BigCommerce checkout
// (confirmed with the user) — this cross-checks Razorpay's own payment
// records against sitara_orders, so a payment that came through Razorpay but
// never turned into a recorded order (a sync gap, or a manual/DM sale that
// still went through the same Razorpay account) gets surfaced instead of
// silently missed.

const mapRazorpayPayment = (r) => r && ({
  id: r.id, razorpayPaymentId: r.razorpay_payment_id, amount: Number(r.amount),
  status: r.status, orderId: r.order_id, capturedAt: r.captured_at, createdAt: r.created_at,
  method: r.method ?? null, isInternational: r.is_international == null ? null : !!r.is_international,
});

// Shared by GET /orders, GET /orders/:id, and GET /orders/export so every
// order view shows the same Razorpay payment id(s) linked to it — one place
// to keep them in sync instead of separate copies drifting apart. An order
// can (rarely) have more than one matched payment — joined and
// comma-separated so nothing is silently dropped. isInternational is true if
// ANY linked payment on that order is flagged international.
async function razorpayIdsByOrderId(db, orderIds) {
  const map = new Map();
  if (!orderIds.length) return map;
  const rows = await db('sitara_razorpay_payments').whereIn('order_id', orderIds)
    .select('order_id', 'razorpay_payment_id', 'is_international');
  for (const p of rows) {
    if (!p.razorpay_payment_id) continue;
    const existing = map.get(p.order_id);
    const razorpayId = existing ? `${existing.razorpayId}, ${p.razorpay_payment_id}` : p.razorpay_payment_id;
    const isInternational = (existing && existing.isInternational) || !!p.is_international;
    map.set(p.order_id, { razorpayId, isInternational });
  }
  return map;
}

function razorpayApiHeaders() {
  const basic = Buffer.from(`${config.razorpay.keyId}:${config.razorpay.keySecret}`).toString('base64');
  return { Authorization: `Basic ${basic}`, Accept: 'application/json' };
}

async function fetchRazorpayPayment(paymentId) {
  const res = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}`, { headers: razorpayApiHeaders() });
  if (!res.ok) throw new Error(`Razorpay payment fetch failed (${res.status}): ${await res.text()}`);
  return res.json();
}

/**
 * `from`/`to` are optional Unix-second timestamps (Razorpay's own `from`/`to`
 * query params on this endpoint) — omit both for the existing all-time
 * behavior (the daily backfill scheduler's own use), or pass both to scope a
 * call to one window (src/sitaraWeeklyReconciliation.js's trailing-week pull).
 */
async function listAllRazorpayPayments({ from, to } = {}) {
  const payments = [];
  let skip = 0;
  const count = 100; // Razorpay's max page size
  const range = (from ? `&from=${from}` : '') + (to ? `&to=${to}` : '');
  for (;;) {
    const res = await fetch(`https://api.razorpay.com/v1/payments?count=${count}&skip=${skip}${range}`, { headers: razorpayApiHeaders() });
    if (!res.ok) throw new Error(`Razorpay payment list failed (${res.status}): ${await res.text()}`);
    const page = await res.json();
    const items = page.items || [];
    payments.push(...items);
    if (items.length < count) break;
    skip += count;
  }
  return payments;
}

/**
 * Matches a Razorpay payment to a sitara_orders row via the CUSTOMER, not a
 * direct order reference — confirmed with the user this is what's needed
 * (name/id/email cross-check), since Razorpay's own payment record doesn't
 * carry a BigCommerce/Sitara order id. Matches the customer by email first
 * (most reliable), falls back to phone. Among that customer's orders, picks
 * one whose total is within ₹1 of the payment amount and isn't already
 * linked to another payment — leaves order_id null (surfaced as unmatched
 * in the reconciliation list) if no confident match is found at either step.
 */
async function fetchBigCommerceCart(cartId) {
  const res = await fetch(
    `https://api.bigcommerce.com/stores/${config.bigcommerce.storeHash}/v3/carts/${cartId}?include=line_items.physical_items.options,line_items.digital_items.options`,
    { headers: bigcommerceApiHeaders() }
  );
  if (res.status === 404) return null; // expired/already-converted cart — the real "nothing left to recover" case
  if (!res.ok) throw new Error(`BigCommerce cart fetch failed (${res.status})`);
  const body = await res.json();
  return body.data;
}

/**
 * Real, recurring failure mode confirmed live: Razorpay captures payment
 * successfully, but BigCommerce's post-payment redirect fails, and
 * BigCommerce deletes the order entirely even though the customer paid —
 * leaving no order, nothing in their account, a real trust problem. The
 * BigCommerce-Razorpay checkout integration stamps the cart id onto the
 * payment's own notes (notes.bigc_cart_id); BigCommerce carts persist 30
 * days from last modification, so the REAL cart contents (not guessed) are
 * usually still recoverable even after the order itself is gone.
 *
 * Deliberately does NOT push anything to BigCommerce itself — creates the
 * order locally only, source:'recovered', so a human can review real
 * recovered orders before anything customer-facing happens. That push
 * mechanism needs its own decision (BigCommerce's v2 order-create API does
 * NOT send the customer the usual confirmation email — their own docs
 * recommend a cart->checkout conversion for that — not decided yet).
 *
 * Returns the new order's id, or null if nothing could be recovered (cart
 * also expired/gone — genuinely nothing left to reconstruct from).
 */
// SQL Server unique-constraint/unique-index violation error numbers — the
// exact signal that recoverOrderFromCart's own INSERT lost the race to a
// concurrent call for the SAME payment (see patch_19's own header comment
// for why this replaced a plain pre-check SELECT, which could never be
// atomic). Checks a few property paths since the exact shape varies by
// driver wrapper (plain `mssql`, tedious-via-knex, etc.) and this has never
// been exercised live yet.
function isUniqueViolation(e) {
  const num = e?.number ?? e?.originalError?.info?.number ?? e?.code;
  return num === 2601 || num === 2627;
}

async function recoverOrderFromCart(db, entity) {
  const bigcCartId = entity.notes?.bigc_cart_id;
  if (!bigcCartId || !config.bigcommerce.enabled) return null;

  // Idempotency — don't recreate an order for the same payment/cart on a
  // later backfill run just because it's still sitting unpushed. This is
  // now just a cheap, non-authoritative short-circuit (saves re-fetching
  // the BigCommerce cart for the common case); the REAL guarantee against
  // a concurrent webhook+backfill race is the UNIQUE index on
  // recovered_from_payment_id below, enforced atomically by the database,
  // not by this check.
  const already = await db('sitara_orders').where({ recovered_from_payment_id: entity.id }).first();
  if (already) return already.id;

  let cart;
  try {
    cart = await fetchBigCommerceCart(bigcCartId);
  } catch (e) {
    console.error(`[sitara] cart recovery: fetch failed for cart ${bigcCartId} (payment ${entity.id}):`, e.message);
    return null;
  }
  if (!cart) return null; // cart genuinely expired/gone — nothing left to recover from

  const lineItems = [
    ...(cart.line_items?.physical_items || []),
    ...(cart.line_items?.digital_items || []),
  ];
  if (!lineItems.length) return null; // cart exists but is empty — nothing meaningful to recreate

  let customerId = null;
  if (entity.email || entity.contact) {
    let customer = entity.email ? await db('sitara_customers').where({ email: entity.email }).first() : null;
    if (!customer && entity.contact) customer = await db('sitara_customers').where({ phone: entity.contact }).first();
    if (!customer) {
      const custId = newId('cust');
      await db('sitara_customers').insert({
        id: custId, name: entity.email ? entity.email.split('@')[0] : `Customer ${entity.contact || ''}`.trim(),
        email: entity.email || null, phone: entity.contact || null, source: 'manual',
      });
      customer = await db('sitara_customers').where({ id: custId }).first();
    }
    customerId = customer.id;
  }

  const orderId = newId('sord');
  const orderNumber = await nextOrderNumber(db);
  const total = Number(entity.amount || 0) / 100;
  try {
    await db('sitara_orders').insert({
      id: orderId, order_number: orderNumber, customer_id: customerId,
      status: 'awaiting_fulfillment', total, source: 'recovered',
      recovered_from_payment_id: entity.id,
      notes: `Recovered from Razorpay payment ${entity.id} (original BigCommerce order ${entity.notes?.bigc_order_id || 'unknown'}, cart ${bigcCartId}) — BigCommerce deleted the original order after a failed checkout redirect. NOT YET pushed to BigCommerce — needs manual review.`,
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    // Lost the race — a concurrent call (webhook vs. backfill, or two
    // overlapping backfill runs) already inserted a row for this exact
    // payment between our pre-check SELECT above and this INSERT. That's
    // fine: the database just did its job. Return the winner's id instead
    // of a half-created, orphaned order with no items.
    const winner = await db('sitara_orders').where({ recovered_from_payment_id: entity.id }).first();
    return winner ? winner.id : null;
  }
  for (const li of lineItems) {
    await db('sitara_order_items').insert({
      id: newId('soi'), order_id: orderId, product_id: null,
      product_name: li.name || li.sku || 'Recovered item',
      quantity: li.quantity || 1,
      unit_price: Number(li.list_price?.value ?? li.sale_price?.value ?? li.unit_price ?? 0),
      line_total: Number(li.extended_list_price?.value ?? li.extended_sale_price?.value ?? 0) || undefined,
    });
  }
  // AUTOMATIC push DISABLED 2026-10-12 (user instruction, after the
  // is_deleted bug created 53 live duplicate orders) — recovery still
  // happens and the order is still created LOCALLY, but nothing gets
  // pushed to BigCommerce or emailed to a customer without an explicit
  // human trigger via POST /orders/:id/push-to-bigcommerce. Do not
  // re-enable this call without explicit instruction.
  console.log(`[sitara] recovered order ${orderNumber} from Razorpay payment ${entity.id} (cart ${bigcCartId}) — sitting locally, needs manual review/push.`);
  return orderId;
}

/**
 * Creates a REAL replacement order on BigCommerce for a local order that
 * needs one (source:'recovered', or bigcommerce_deleted:true) — via the
 * plain v2 Orders API. Deliberately NOT the cart->checkout conversion path:
 * confirmed via BigCommerce's own docs this customer already paid outside
 * BigCommerce's checkout (via Razorpay directly), so there's no live
 * payment step to complete through BigCommerce's own gateway flow, and
 * faking one would be genuinely fragile against a real store with no
 * sandbox to test against. The real tradeoff, accepted deliberately:
 * BigCommerce's own order-confirmation email does NOT fire for a v2-created
 * order — sendOrderRecoveryEmail below is what actually tells the customer,
 * using OUR OWN email system instead of depending on BigCommerce's.
 *
 * Catalog products use a real product_id (via sitara_products.bigcommerce_product_id)
 * when known; anything else (every 'recovered' order's items, since cart
 * recovery never resolves back to our own catalog) falls back to a BigCommerce
 * "custom product" line item — still billed correctly, just not linked to
 * BigCommerce's own inventory tracking for that line.
 */
async function pushReplacementOrderToBigCommerce(db, orderId) {
  const order = await db('sitara_orders').where({ id: orderId }).first();
  if (!order) throw new Error(`Order ${orderId} not found.`);
  const items = await db('sitara_order_items').where({ order_id: orderId });
  if (!items.length) throw new Error(`Order ${order.order_number} has no line items to push.`);
  const customer = order.customer_id ? await db('sitara_customers').where({ id: order.customer_id }).first() : null;
  if (!customer?.email) throw new Error(`Order ${order.order_number} has no customer email on file — can't create a BigCommerce order or notify the customer.`);

  const nameParts = (customer.name || 'Customer').trim().split(/\s+/);
  const firstName = nameParts[0] || 'Customer';
  const lastName = nameParts.slice(1).join(' ') || '.';
  // zip is a hard requirement of BigCommerce's own API — a recovered order's
  // customer record often has no real address (Razorpay's payment data only
  // gives email/phone, not a shipping address). Using a clearly-fake
  // placeholder rather than failing outright: the ORDER existing and the
  // customer being notified matters more than shipping logistics being
  // perfect on the first try — staff_notes flags it for manual correction.
  const hasRealAddress = !!(customer.address_line1 && customer.postal_code);
  const billing_address = {
    first_name: firstName, last_name: lastName,
    street_1: customer.address_line1 || 'ADDRESS NEEDED — contact customer',
    city: customer.city || 'Unknown', state: customer.state || 'Unknown',
    zip: customer.postal_code || '000000',
    country: customer.country || 'India', country_iso2: 'IN',
    email: customer.email, phone: customer.phone || '',
  };

  const products = [];
  for (const item of items) {
    let bcProductId = null;
    if (item.product_id) {
      const product = await db('sitara_products').where({ id: item.product_id }).first();
      bcProductId = product?.bigcommerce_product_id ? Number(product.bigcommerce_product_id) : null;
    }
    if (bcProductId) {
      products.push({ product_id: bcProductId, quantity: Number(item.quantity) || 1 });
    } else {
      products.push({
        name: item.product_name || 'Item', quantity: Number(item.quantity) || 1,
        price_inc_tax: Number(item.unit_price) || 0, price_ex_tax: Number(item.unit_price) || 0,
      });
    }
  }

  const staffNotes = [
    `REPLACEMENT ORDER — ALREADY PAID, DO NOT RE-CHARGE.`,
    order.bigcommerce_order_id ? `Original BigCommerce order ${order.bigcommerce_order_id} was soft-deleted by BigCommerce after a failed checkout redirect.` : `Original order was never created on BigCommerce at all (checkout redirect failed) — recreated from the real cart via Razorpay's payment metadata.`,
    `Internal order: ${order.order_number}.`,
    !hasRealAddress ? `NO REAL SHIPPING ADDRESS ON FILE — contact the customer (${customer.email}${customer.phone ? ', ' + customer.phone : ''}) to confirm before shipping.` : '',
  ].filter(Boolean).join(' ');

  const res = await fetch(`https://api.bigcommerce.com/stores/${config.bigcommerce.storeHash}/v2/orders`, {
    method: 'POST',
    headers: { ...bigcommerceApiHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ billing_address, products, status_id: 11, staff_notes: staffNotes, customer_message: '' }),
  });
  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`BigCommerce order creation failed (${res.status}): ${errBody}`);
  }
  const created = await res.json();

  await db('sitara_orders').where({ id: orderId }).update({
    bigcommerce_order_id: String(created.id), bigcommerce_deleted: false,
    notes: `${order.notes || ''}\n\nPushed as new BigCommerce order ${created.id} on ${new Date().toISOString()}.`.trim(),
    updated_at: new Date(),
  });
  return { bigcommerceOrderId: created.id, hasRealAddress };
}

/** Tells the actual customer their order is confirmed — using OUR OWN email, since BigCommerce's own confirmation email never fires for a v2-created order (see pushReplacementOrderToBigCommerce's own comment). */
async function sendOrderRecoveryEmail(order, items, customer) {
  if (!config.email.enabled || !customer?.email) return { sent: false, reason: 'email not configured or no customer email on file' };
  const itemLines = items.map((i) => `- ${i.product_name} x${i.quantity} (₹${Number(i.unit_price).toFixed(2)})`).join('\n');
  const text = [
    `Hi ${customer.name || 'there'},`,
    '',
    `We had a brief technical issue with our checkout system, but your payment went through successfully and your order is fully confirmed.`,
    '',
    `Order ${order.order_number} — total ₹${Number(order.total).toFixed(2)}:`,
    itemLines,
    '',
    `We'll be in touch with shipping details shortly. Sorry for any confusion, and thank you for your patience!`,
    '',
    `— Sitara Drapes`,
  ].join('\n');

  await sendEmail({
    to: customer.email,
    from: config.email.sitaraOrderSender || undefined,
    subject: `Your Sitara Drapes order ${order.order_number} is confirmed`,
    text,
    html: text.split('\n').map((l) => `<p>${l || '&nbsp;'}</p>`).join(''),
  });
  return { sent: true };
}

/**
 * General-purpose "send order confirmation" email — staff-triggered, for ANY
 * order (not just a recovered/deleted one), usable any time a customer
 * writes in asking "did my order go through?" Deliberately plain wording,
 * no mention of any technical issue (unlike sendOrderRecoveryEmail above,
 * which is specifically for the BigCommerce-deleted-the-order case) — this
 * is the generic "here's your real receipt" email, safe to send for a
 * completely normal order too.
 */
async function sendOrderConfirmationEmail(order, items, customer) {
  if (!config.email.enabled) throw new Error('Email is not configured.');
  if (!customer?.email) throw new Error('This order has no customer email on file to send to.');

  const addressLines = [customer.address_line1, customer.address_line2, [customer.city, customer.state, customer.postal_code].filter(Boolean).join(', '), customer.country]
    .filter(Boolean);

  const itemRows = items.map((i) => `
    <tr>
      <td style="padding:8px 0;border-bottom:1px solid #eee;">${i.product_name}</td>
      <td style="padding:8px 0;border-bottom:1px solid #eee;text-align:center;">${i.quantity}</td>
      <td style="padding:8px 0;border-bottom:1px solid #eee;text-align:right;">₹${Number(i.unit_price).toFixed(2)}</td>
    </tr>`).join('');
  const itemTextLines = items.map((i) => `  - ${i.product_name} x${i.quantity} — ₹${Number(i.unit_price).toFixed(2)}`).join('\n');

  const text = [
    `Hi ${customer.name || 'there'},`,
    '',
    `This confirms we've received your payment and your order is confirmed.`,
    '',
    `Order: ${order.order_number}`,
    `Total: ₹${Number(order.total).toFixed(2)}`,
    '',
    `Items:`,
    itemTextLines,
    '',
    addressLines.length ? `Shipping to:\n  ${addressLines.join('\n  ')}` : '',
    '',
    `Thank you for shopping with us!`,
    '',
    `— Sitara Drapes`,
  ].filter((l) => l !== '').join('\n');

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:480px;">
      <p>Hi ${customer.name || 'there'},</p>
      <p>This confirms we've received your payment and your order is confirmed.</p>
      <p><strong>Order:</strong> ${order.order_number}<br/><strong>Total:</strong> ₹${Number(order.total).toFixed(2)}</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;">
        <thead><tr>
          <th style="text-align:left;border-bottom:2px solid #333;padding:8px 0;">Item</th>
          <th style="text-align:center;border-bottom:2px solid #333;padding:8px 0;">Qty</th>
          <th style="text-align:right;border-bottom:2px solid #333;padding:8px 0;">Price</th>
        </tr></thead>
        <tbody>${itemRows}</tbody>
      </table>
      ${addressLines.length ? `<p><strong>Shipping to:</strong><br/>${addressLines.join('<br/>')}</p>` : ''}
      <p>Thank you for shopping with us!</p>
      <p>— Sitara Drapes</p>
    </div>`;

  await sendEmail({
    to: customer.email,
    from: config.email.sitaraOrderSender || undefined,
    subject: `Your Sitara Drapes order ${order.order_number} is confirmed`,
    text, html,
  });
}

/** Runs both steps for one order — best-effort, same convention as every other outbound integration here: a failure never blocks or rolls back anything that already happened, just logs clearly. */
async function recreateOnBigCommerceAndNotify(db, orderId) {
  let pushResult;
  try {
    pushResult = await pushReplacementOrderToBigCommerce(db, orderId);
  } catch (e) {
    console.error(`[sitara] BigCommerce replacement push failed for order ${orderId}:`, e.message);
    return { pushed: false, emailed: false, error: e.message };
  }
  const order = await db('sitara_orders').where({ id: orderId }).first();
  const items = await db('sitara_order_items').where({ order_id: orderId });
  const customer = order.customer_id ? await db('sitara_customers').where({ id: order.customer_id }).first() : null;
  try {
    await sendOrderRecoveryEmail(order, items, customer);
  } catch (e) {
    console.error(`[sitara] customer recovery email failed for order ${orderId}:`, e.message);
    return { pushed: true, bigcommerceOrderId: pushResult.bigcommerceOrderId, emailed: false, error: e.message };
  }
  console.log(`[sitara] order ${order.order_number} pushed to BigCommerce as ${pushResult.bigcommerceOrderId} and customer notified.`);
  return { pushed: true, bigcommerceOrderId: pushResult.bigcommerceOrderId, emailed: true };
}

// Every "already linked" check below excludes THIS SAME payment's own row —
// confirmed live 2026-12-01 that without this exclusion, a payment that was
// already correctly matched on an earlier sync would see its OWN prior link
// as "this order is taken by someone else" on its next re-sync (daily
// scheduler, a manual backfill, a resent webhook), return null, and have
// that null WRITTEN OVER its own previously-correct order_id by
// syncRazorpayPayment's update() call — silently erasing a good match every
// time the payment was re-synced. This is why matches kept not "sticking":
// each one only survived until the next re-sync cycle touched it.
async function matchRazorpayPaymentToOrder(db, entity) {
  // Confirmed live 2026-12-02: a FAILED payment represents no real money,
  // but nothing here ever excluded one from being matched — the
  // customer+amount fallback in particular has no time constraint at all,
  // so a failed attempt from weeks earlier could (and did, 45 real cases
  // found) get linked to a brand-new real order just because the same
  // customer later paid the same amount successfully. Worse, once linked,
  // it blocked the REAL captured payment for that order from ever matching
  // (the "already linked" check doesn't care which payment got there
  // first). A failed payment should never represent "this order's payment"
  // at all — bail out before even trying.
  if (entity.status === 'failed') return null;

  const notLinkedToThisPayment = (q) => q.whereNot({ razorpay_payment_id: entity.id });

  // Primary match: the BigCommerce-Razorpay checkout integration stamps the
  // real BigCommerce order id straight onto the payment's own notes
  // (notes.bigc_order_id) — an exact key, confirmed live to be present on
  // the real majority of payments. This is far more reliable than the
  // customer+amount heuristic below, which depends on a sitara_customers
  // row already existing with a matching email/phone AND the amount landing
  // within a ₹1 tolerance — live-confirmed that heuristic alone was leaving
  // ~80% of real, already-synced orders sitting unlinked for no good reason.
  const bigcOrderId = entity.notes?.bigc_order_id;
  if (bigcOrderId) {
    const order = await db('sitara_orders').where({ bigcommerce_order_id: String(bigcOrderId) }).first();
    if (order) {
      const alreadyLinked = await notLinkedToThisPayment(db('sitara_razorpay_payments').where({ order_id: order.id })).first();
      if (!alreadyLinked) return order.id;
    }
  }

  // Same idea, for the Shopify-side checkout — whatever Razorpay app Shopify
  // uses may stamp its own order-identifying note field. Harmless to check
  // even if it never fires: the customer+amount and amount+time-proximity
  // fallbacks below already cover Shopify orders regardless.
  const shopifyOrderId = entity.notes?.shopify_order_id;
  if (shopifyOrderId) {
    const order = await db('sitara_orders').where({ shopify_order_id: String(shopifyOrderId) }).first();
    if (order) {
      const alreadyLinked = await notLinkedToThisPayment(db('sitara_razorpay_payments').where({ order_id: order.id })).first();
      if (!alreadyLinked) return order.id;
    }
  }

  // Fallback: the older customer+amount heuristic, for payments from before
  // this metadata existed or from a flow that doesn't set it.
  const amountRupees = Number(entity.amount || 0) / 100; // Razorpay amounts are in paise
  let customer = null;
  if (entity.email) customer = await db('sitara_customers').where({ email: entity.email }).first();
  // Confirmed live 2026-12-02: an exact phone match was unreliable enough to
  // cause a real, confirmed wrong match — two different customers' payments
  // got cross-linked to each other's orders. Shopify stores a customer's
  // phone exactly however they typed it at checkout (sometimes with +91,
  // sometimes without, sometimes with spaces/dashes), while Razorpay's
  // entity.contact is always a clean +91-prefixed number — an exact-string
  // match silently fails whenever the two don't happen to agree on format,
  // which then falls through to the much weaker time-window fallback below.
  // Comparing just the last 10 digits (a full Indian mobile number) sidesteps
  // every formatting variant without needing to guess which one is "right".
  if (!customer && entity.contact) {
    const last10 = String(entity.contact).replace(/\D/g, '').slice(-10);
    if (last10.length === 10) {
      customer = await db('sitara_customers')
        .whereRaw("RIGHT(REPLACE(REPLACE(REPLACE(phone, ' ', ''), '-', ''), '+', ''), 10) = ?", [last10])
        .first();
    }
  }
  if (customer) {
    const candidateOrders = await db('sitara_orders').where({ customer_id: customer.id });
    for (const order of candidateOrders) {
      if (Math.abs(Number(order.total) - amountRupees) > 1) continue;
      const alreadyLinked = await notLinkedToThisPayment(db('sitara_razorpay_payments').where({ order_id: order.id })).first();
      if (!alreadyLinked) return order.id;
    }
  }

  // Tertiary fallback: live-confirmed 2026-11-03 that the two heuristics
  // above were STILL leaving the large majority of a given month's captured
  // payments unlinked (18 of 21 for Oct 14-31) despite an obviously correct,
  // unambiguous order sitting right there — entity.notes.bigc_order_id isn't
  // always stamped, and entity.email/entity.contact frequently don't match
  // sitara_customers' stored value verbatim (e.g. Razorpay's
  // "+91 97-69-545529" vs BigCommerce's stored "9769545529"). This matches
  // purely on amount + order-creation-time proximity to the payment's own
  // capture time, which needs neither field — and only ever returns a match
  // when there is EXACTLY ONE unlinked order at that exact amount within the
  // window, so it can't misfire on an ambiguous day.
  const capturedAt = entity.created_at ? new Date(entity.created_at * 1000) : new Date();
  const windowStart = new Date(capturedAt.getTime() - 15 * 60 * 1000);
  const windowEnd = new Date(capturedAt.getTime() + 15 * 60 * 1000);
  const nearbyOrders = await db('sitara_orders')
    .whereRaw('ABS(total - ?) < 1', [amountRupees])
    .andWhere('created_at', '>=', windowStart)
    .andWhere('created_at', '<=', windowEnd);
  const unlinkedNearbyOrders = [];
  for (const order of nearbyOrders) {
    const alreadyLinked = await notLinkedToThisPayment(db('sitara_razorpay_payments').where({ order_id: order.id })).first();
    if (!alreadyLinked) unlinkedNearbyOrders.push(order);
  }
  if (unlinkedNearbyOrders.length === 1) return unlinkedNearbyOrders[0].id;
  return null;
}

// Razorpay can succeed while BigCommerce's own checkout callback never fires
// (a real failure mode reported live: BC leaves the order stuck at
// "Incomplete" despite the customer having actually paid). Once a captured
// payment is confidently matched to a local order (matchRazorpayPaymentToOrder
// above — same customer + amount), if that order is still stuck at
// 'incomplete' this corrects it to 'awaiting_fulfillment' both locally AND on
// BigCommerce itself — best-effort on the BigCommerce push (mirrors
// PATCH /orders/:id/status's own bigcommerceSyncError handling: a push
// failure never blocks the local correction, just gets logged for retry).
async function reconcileIncompleteOrder(db, io, companySlug, orderId) {
  const order = await db('sitara_orders').where({ id: orderId }).first();
  if (!order || order.status !== 'incomplete') return;

  await db('sitara_orders').where({ id: orderId }).update({
    status: 'awaiting_fulfillment', status_changed_at: new Date(), flagged: 0, updated_at: new Date(),
  });
  if (order.bigcommerce_order_id) {
    try {
      await pushStatusToBigCommerce(order.bigcommerce_order_id, 'awaiting_fulfillment');
    } catch (e) {
      console.error(`[sitara] reconcile: BigCommerce status push failed for order ${order.id}:`, e.message);
    }
  }
  const saved = await ordersQuery(db).where('sitara_orders.id', orderId).first();
  if (io) io.to(companySlug).emit('sitara:order_updated', mapOrder(saved));
}

// Real, recurring race CONFIRMED LIVE (2026-10-14): Razorpay's payment.captured
// webhook and BigCommerce's own order-creation webhook are two independent
// deliveries that can land in EITHER order. When Razorpay's arrives first,
// matchRazorpayPaymentToOrder finds nothing — the real BigCommerce order
// hasn't been inserted by ITS OWN webhook yet — and recoverOrderFromCart used
// to run immediately, creating a genuine DUPLICATE order moments before the
// real one landed normally. This is a DIFFERENT race from the one
// recovered_from_payment_id's unique index already fixed (that one was two
// concurrent calls for the SAME payment; this is one payment racing a
// SEPARATE webhook for the same purchase) — confirmed via three real pairs
// the same day: in every case, zero sitara_razorpay_payments rows existed
// for the real BigCommerce order at all (so it's not a same-payment
// collision), and the real order's OWN webhook landed only 22-29s after this
// one fired (sitara_orders.created_at for a 'bigcommerce' row is backdated
// to BigCommerce's own order date, which is why that gap wasn't visible
// just from comparing timestamps already in the table).
//
// Retries the match a few times with backoff before concluding the order is
// genuinely gone — comfortably past the observed 22-29s gap, short enough
// that a truly deleted order still recovers well within ~65s, same end
// result as before, just no longer racing a webhook that's already in flight.
const LATE_BIGCOMMERCE_WEBHOOK_RETRY_DELAYS_MS = [15_000, 20_000, 30_000]; // cumulative 15s / 35s / 65s

// Razorpay only flags international/domestic on the CARD sub-object
// (card.international) — confirmed against Razorpay's own documented payment
// entity shape, not yet live-verified against a real international-card
// payment on this account (no Razorpay API key available in this dev
// environment to check). UPI/netbanking/wallet have no such concept at all
// (UPI is domestic-only by NPCI design) — those are treated as `false`
// (local), not null/unknown, so the filter below has a clean yes/no to work
// with rather than a third "unknown" state for the common case.
function extractPaymentMethodInfo(entity) {
  const method = entity.method || null;
  const isInternational = method === 'card' ? !!entity.card?.international : false;
  return { method, isInternational };
}

async function syncRazorpayPayment(db, io, companySlug, entity) {
  const existing = await db('sitara_razorpay_payments').where({ razorpay_payment_id: entity.id }).first();
  let orderId = await matchRazorpayPaymentToOrder(db, entity);
  // Defensive net on top of the self-exclusion fix above: a re-sync must
  // never regress an already-established link back to null. Once a payment
  // is genuinely matched, keep that match unless a DIFFERENT real order is
  // found — never silently clear it just because one re-match attempt
  // didn't recompute it.
  if (!orderId && existing?.order_id) orderId = existing.order_id;
  // Real money captured, no matching order anywhere, but the payment's own
  // notes gives us a cart to recover from — the actual "BigCommerce deleted
  // the order" case this whole function exists to catch.
  if (!orderId && entity.status === 'captured') {
    for (const delay of LATE_BIGCOMMERCE_WEBHOOK_RETRY_DELAYS_MS) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      orderId = await matchRazorpayPaymentToOrder(db, entity);
      if (orderId) break;
    }
    if (!orderId) orderId = await recoverOrderFromCart(db, entity);
  }
  const { method, isInternational } = extractPaymentMethodInfo(entity);
  const row = {
    amount: Number(entity.amount || 0) / 100,
    status: entity.status,
    order_id: orderId,
    captured_at: entity.created_at ? new Date(entity.created_at * 1000) : new Date(),
    method,
    is_international: isInternational,
  };
  if (existing) {
    await db('sitara_razorpay_payments').where({ id: existing.id }).update(row);
  } else {
    await db('sitara_razorpay_payments').insert({ id: newId('rzp'), razorpay_payment_id: entity.id, ...row });
  }
  if (orderId && entity.status === 'captured') {
    await reconcileIncompleteOrder(db, io, companySlug, orderId);
    // Safety net, same reasoning as the daily Razorpay backfill existing for
    // exactly this reason — don't rely on BigCommerce's own deletion webhook
    // alone (confirmed live elsewhere this exact session: webhook delivery
    // genuinely isn't 100% reliable). Re-checks BigCommerce's live is_deleted
    // flag for this specific order on every payment sync, not just when a
    // webhook happens to fire for it.
    await refreshBigCommerceDeletedFlag(db, orderId);
  }
}

/** Re-fetches ONE order's live BigCommerce state and updates bigcommerce_deleted if it's drifted — cheap (one order, not a full re-sync) and safe to call often. */
/**
 * DISABLED 2026-10-12 — live-confirmed BigCommerce's v2 order object's
 * is_deleted field is NOT a reliable "hidden from the customer" signal: a
 * completely normal, long-fulfilled control order (BC #100) ALSO returned
 * is_deleted: true, proving the single data point this was built on (order
 * 401) didn't mean what it looked like it meant. Acting on it created 53
 * real duplicate orders on the live BigCommerce store before this was
 * caught. Left as a no-op (not deleted) so the call site doesn't need
 * touching again once a real signal is found — do NOT re-enable the
 * recreateOnBigCommerceAndNotify call below without first validating
 * whatever new signal is used against BOTH a known-good order AND a
 * known-bad one, the exact check that was skipped the first time.
 */
async function refreshBigCommerceDeletedFlag() {
  return;
}

function verifyRazorpayWebhook(req) {
  if (!config.razorpay.webhookSecret) {
    console.warn('[sitara] RAZORPAY_WEBHOOK_SECRET not set — skipping webhook verification.');
    return true;
  }
  const signature = req.headers['x-razorpay-signature'];
  if (!signature || !req.rawBody) return false;
  const expected = crypto.createHmac('sha256', config.razorpay.webhookSecret).update(req.rawBody).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  } catch {
    return false;
  }
}

// POST /api/:slug/sitara/razorpay/webhook — Razorpay DOES sign webhooks with
// a computed HMAC-SHA256 of the raw body (unlike BigCommerce), checked
// against X-Razorpay-Signature. Set the same value as RAZORPAY_WEBHOOK_SECRET
// when creating the webhook in Razorpay's dashboard (Settings > Webhooks),
// subscribed to the "payment.captured" event.
router.post('/razorpay/webhook', async (req, res) => {
  res.sendStatus(200); // ack fast — same reasoning as the other webhooks
  try {
    if (!config.razorpay.enabled) return;
    if (!verifyRazorpayWebhook(req)) {
      console.error('[sitara] rejected a Razorpay webhook POST with an invalid/missing signature.');
      return;
    }
    const entity = req.body?.payload?.payment?.entity;
    if (!entity) return;
    await syncRazorpayPayment(req.db, req.io, req.company.slug, entity);
  } catch (e) {
    console.error('[sitara] Razorpay webhook processing failed:', e);
  }
});

// GET /api/:slug/sitara/razorpay/debug/:paymentId — raw Razorpay payment
// object, unmodified. Same purpose as the BigCommerce debug endpoint: verify
// field names (email/contact/notes shape) against a REAL payment before
// trusting matchRazorpayPaymentToOrder's assumptions. Temporary diagnostic.
router.get('/razorpay/debug/:paymentId', async (req, res) => {
  if (!config.razorpay.enabled) return res.status(503).json({ error: 'Razorpay is not configured.' });
  try {
    const payment = await fetchRazorpayPayment(req.params.paymentId);
    res.json({ payment });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const razorpayBackfillStatus = new Map();

// POST /api/:slug/sitara/razorpay/backfill — same fire-and-forget pattern as
// the BigCommerce backfill (a real payment history can exceed any client's
// own timeout). Safe to re-run — syncRazorpayPayment upserts by razorpay_payment_id.
router.post('/razorpay/backfill', async (req, res) => {
  if (!config.razorpay.enabled) return res.status(503).json({ error: 'Razorpay is not configured.' });
  const slug = req.company.slug;
  if (razorpayBackfillStatus.get(slug)?.status === 'running') {
    return res.status(409).json({ error: 'A backfill is already running for this company — check GET /razorpay/backfill/status.' });
  }
  razorpayBackfillStatus.set(slug, { status: 'running', startedAt: new Date() });
  res.json({ started: true, message: 'Running in the background — poll GET /razorpay/backfill/status for progress.' });

  const db = req.db;
  const io = req.io;
  (async () => {
    try {
      const payments = await listAllRazorpayPayments();
      let succeeded = 0;
      const failures = [];
      for (const entity of payments) {
        try {
          await syncRazorpayPayment(db, io, slug, entity);
          succeeded += 1;
        } catch (e) {
          failures.push({ id: entity.id, error: e.message });
        }
      }
      razorpayBackfillStatus.set(slug, { status: 'completed', totalFound: payments.length, succeeded, failed: failures.length, failures, finishedAt: new Date() });
    } catch (e) {
      razorpayBackfillStatus.set(slug, { status: 'failed', error: e.message, finishedAt: new Date() });
    }
  })();
});

router.get('/razorpay/backfill/status', (req, res) => {
  res.json(razorpayBackfillStatus.get(req.company.slug) || { status: 'never_run' });
});

// GET /api/:slug/sitara/razorpay-payments — the actual reconciliation list:
// every known Razorpay payment, with customer/order info if matched. This is
// what the new "Razorpay" section reads from.
router.get('/razorpay-payments', async (req, res) => {
  try {
    const rows = await req.db('sitara_razorpay_payments')
      .leftJoin('sitara_orders', 'sitara_razorpay_payments.order_id', 'sitara_orders.id')
      .leftJoin('sitara_customers', 'sitara_orders.customer_id', 'sitara_customers.id')
      .select(
        'sitara_razorpay_payments.*',
        'sitara_orders.order_number as order_number',
        'sitara_customers.name as customer_name',
        'sitara_customers.email as customer_email'
      )
      .orderBy('sitara_razorpay_payments.captured_at', 'desc');
    res.json(rows.map((r) => ({
      ...mapRazorpayPayment(r),
      matched: !!r.order_id,
      orderNumber: r.order_number || null,
      customerName: r.customer_name || null,
      customerEmail: r.customer_email || null,
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

async function nextOrderNumber(db) {
  const last = await db('sitara_orders').orderBy('created_at', 'desc').first();
  if (!last || !last.order_number) return 'SORD-0001';
  const match = last.order_number.match(/(\d+)$/);
  const next = match ? parseInt(match[1], 10) + 1 : 1;
  return 'SORD-' + String(next).padStart(4, '0');
}

// Bare YYYY-MM-DD strings come from the Orders page's/export's date-range
// picker, which lets someone pick calendar dates the way they experience
// them — IST, this business's one real locale (same reasoning as
// engine.js's own IST anchoring for AIDA's date-range tool calls). A plain
// `new Date('2026-11-30')` parses as UTC midnight, not IST midnight — since
// sitara_orders.created_at is stored as a real UTC instant, that silently
// excludes every order from 5:30am IST on the named END date onward
// (05:30 IST = 00:00 UTC), which is why a "20th to 30th Nov" export was
// coming back with zero orders for the entire 30th. AIDA's own tool calls
// already send full ISO datetimes pre-computed in UTC for IST boundaries
// (engine.js), so a value that already contains a time component is passed
// through untouched — only a bare date string gets this treatment.
const IST_OFFSET = '+05:30';
function parseCreatedFrom(value) {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(`${value}T00:00:00.000${IST_OFFSET}`);
  return new Date(value);
}
function parseCreatedToExclusive(value) {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    // Inclusive of the WHOLE IST calendar day named — the exclusive upper
    // bound is the start of the NEXT IST day, not this day's own midnight.
    const startOfDay = new Date(`${value}T00:00:00.000${IST_OFFSET}`);
    return new Date(startOfDay.getTime() + 24 * 60 * 60 * 1000);
  }
  return new Date(value);
}

// Shared by GET /orders and GET /orders/export so the export always matches
// exactly what the Orders list page's own filters would show — one place to
// keep both in sync instead of two copies drifting apart.
function applyOrderFilters(req, q) {
  if (req.query.status) q = q.where({ 'sitara_orders.status': req.query.status });
  if (req.query.source) q = q.where({ 'sitara_orders.source': req.query.source });
  if (req.query.search) {
    const s = `%${req.query.search}%`;
    // Also matches a Razorpay payment id linked to the order (e.g. pasting
    // "pay_U65KXvx1qEu4mx" from Razorpay's own dashboard should find the
    // order it belongs to) — a subquery against sitara_razorpay_payments
    // since that table isn't joined into ordersQuery() itself.
    q = q.where((qb) => {
      qb.where('sitara_orders.order_number', 'like', s)
        .orWhere('sitara_customers.name', 'like', s)
        .orWhereExists(function () {
          this.select(req.db.raw(1)).from('sitara_razorpay_payments')
            .whereRaw('sitara_razorpay_payments.order_id = sitara_orders.id')
            .andWhere('sitara_razorpay_payments.razorpay_payment_id', 'like', s);
        });
    });
  }
  // Real gap confirmed live: AIDA had no way to answer "how many orders
  // came in today" at all — neither this endpoint nor sitara_get_dashboard
  // exposes a created-date filter, so the model was guessing from whatever
  // numbers it could see (the overall awaiting_fulfillment count, or a
  // misread 'completed'-status filter) and answering confidently wrong.
  // createdFrom/createdTo are plain ISO date(-time) strings — the caller
  // (AIDA's tool call, or the Orders export date-range picker) computes the
  // actual range, e.g. "today" = today's date through tomorrow's, so this
  // stays a general date-range filter rather than a single hardcoded
  // "today" special case.
  if (req.query.createdFrom) q = q.where('sitara_orders.created_at', '>=', parseCreatedFrom(req.query.createdFrom));
  if (req.query.createdTo) q = q.where('sitara_orders.created_at', '<', parseCreatedToExclusive(req.query.createdTo));
  // "Type of product" filter (Orders page) — an order has no product of
  // its own, only line items, so this matches any order with at least one
  // sitara_order_items row for the given product.
  if (req.query.productId) {
    const productId = req.query.productId;
    q = q.whereExists(function () {
      this.select(req.db.raw(1)).from('sitara_order_items')
        .whereRaw('sitara_order_items.order_id = sitara_orders.id')
        .andWhere('sitara_order_items.product_id', productId);
    });
  }
  return q;
}

// GET /api/:slug/sitara/orders?status=...&source=...&search=... — search
// matches order number or the linked customer's name.
router.get('/orders', async (req, res) => {
  try {
    const q = applyOrderFilters(req, ordersQuery(req.db));
    const rows = await q.orderBy('sitara_orders.created_at', 'desc');
    const razorpayIdByOrder = await razorpayIdsByOrderId(req.db, rows.map((r) => r.id));
    let mapped = rows.map((r) => {
      const rzp = razorpayIdByOrder.get(r.id);
      return { ...mapOrder(r), razorpayId: rzp?.razorpayId || null, isInternationalPayment: rzp?.isInternational || false };
    });
    // international=true/false filters to only international (or only
    // local) payments — applied here, not in applyOrderFilters, since
    // international-ness lives on the linked razorpay payment, not on
    // sitara_orders itself.
    if (req.query.international === 'true') mapped = mapped.filter((o) => o.isInternationalPayment);
    else if (req.query.international === 'false') mapped = mapped.filter((o) => !o.isInternationalPayment);
    // Stale orders float to the top (oldest-unchanged first) so the ones
    // needing attention are never buried under recent activity; everything
    // else keeps the recency order the query already produced.
    mapped.sort((a, b) => {
      if (a.isStale !== b.isStale) return a.isStale ? -1 : 1;
      if (a.isStale && b.isStale) return new Date(a.statusChangedAt) - new Date(b.statusChangedAt);
      return 0;
    });
    res.json(mapped);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function csvCell(val) {
  if (val === null || val === undefined) return '';
  const s = String(val);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// GET /api/:slug/sitara/orders/export?createdFrom=&createdTo=&status=&source=&search=&productId=&format=xlsx|csv
// Same filters as GET /orders (date-range included) so "export" always
// matches whatever the Orders list is currently showing — one row PER ORDER
// ITEM (not per order) so product/quantity/price are exact figures, not a
// joined summary string. Registered BEFORE GET /orders/:id so "export"
// itself is never swallowed as an :id value.
router.get('/orders/export', async (req, res) => {
  try {
    const format = (req.query.format || 'xlsx').toLowerCase() === 'csv' ? 'csv' : 'xlsx';
    const q = applyOrderFilters(req, ordersQuery(req.db));
    const orders = await q.orderBy('sitara_orders.created_at', 'desc');
    const orderIds = orders.map((o) => o.id);
    const items = orderIds.length
      ? await req.db('sitara_order_items').whereIn('order_id', orderIds)
      : [];
    const itemsByOrder = new Map();
    for (const it of items) {
      if (!itemsByOrder.has(it.order_id)) itemsByOrder.set(it.order_id, []);
      itemsByOrder.get(it.order_id).push(it);
    }

    const razorpayIdByOrder = await razorpayIdsByOrderId(req.db, orderIds);

    const rows = [];
    for (const o of orders) {
      const mapped = mapOrder(o);
      const address = [mapped.customerAddressLine1, mapped.customerAddressLine2, mapped.customerCity,
        mapped.customerState, mapped.customerPostalCode, mapped.customerCountry].filter(Boolean).join(', ');
      const orderItems = itemsByOrder.get(o.id) || [];
      const rzp = razorpayIdByOrder.get(o.id);
      const razorpayId = rzp?.razorpayId || '';
      const international = rzp?.isInternational ? 'Yes' : 'No';
      // An order with zero line items still gets one row — real data
      // (e.g. an order synced before items were ever recorded) shouldn't
      // just vanish from the export.
      const lines = orderItems.length ? orderItems : [null];
      for (const it of lines) {
        rows.push({
          orderDate: mapped.createdAt, orderNumber: mapped.orderNumber,
          customerName: mapped.customerName || '', customerEmail: mapped.customerEmail || '',
          customerPhone: mapped.customerPhone || '', address,
          product: it ? it.product_name : '', quantity: it ? Number(it.quantity) : '',
          unitPrice: it ? Number(it.unit_price || 0) : '', lineTotal: it ? Number(it.line_total || 0) : '',
          orderStatus: mapped.status, orderTotal: mapped.total, channel: mapped.source,
          razorpayId, international,
        });
      }
    }

    const fromLabel = req.query.createdFrom ? new Date(req.query.createdFrom).toISOString().slice(0, 10) : 'all';
    const toLabel = req.query.createdTo ? new Date(req.query.createdTo).toISOString().slice(0, 10) : 'all';
    const filenameBase = `Sitara_Orders_${fromLabel}_to_${toLabel}`;

    if (format === 'csv') {
      const cols = ['orderDate', 'orderNumber', 'customerName', 'customerEmail', 'customerPhone', 'address',
        'product', 'quantity', 'unitPrice', 'lineTotal', 'orderStatus', 'orderTotal', 'channel', 'razorpayId', 'international'];
      const headerLabels = ['Order Date', 'Order Number', 'Customer Name', 'Email', 'Phone', 'Address',
        'Product', 'Quantity', 'Unit Price', 'Line Total', 'Order Status', 'Order Total', 'Channel', 'Razorpay ID', 'International'];
      const lines = [headerLabels.join(',')];
      for (const r of rows) lines.push(cols.map((c) => csvCell(r[c])).join(','));
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="${filenameBase}.csv"`);
      return res.send(lines.join('\n'));
    }

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Orders');
    sheet.columns = [
      { header: 'Order Date', key: 'orderDate', width: 14 },
      { header: 'Order Number', key: 'orderNumber', width: 16 },
      { header: 'Customer Name', key: 'customerName', width: 24 },
      { header: 'Email', key: 'customerEmail', width: 28 },
      { header: 'Phone', key: 'customerPhone', width: 16 },
      { header: 'Address', key: 'address', width: 40 },
      { header: 'Product', key: 'product', width: 28 },
      { header: 'Quantity', key: 'quantity', width: 10 },
      { header: 'Unit Price', key: 'unitPrice', width: 12 },
      { header: 'Line Total', key: 'lineTotal', width: 12 },
      { header: 'Order Status', key: 'orderStatus', width: 18 },
      { header: 'Order Total', key: 'orderTotal', width: 12 },
      { header: 'Channel', key: 'channel', width: 16 },
      { header: 'Razorpay ID', key: 'razorpayId', width: 24 },
      { header: 'International', key: 'international', width: 14 },
    ];
    sheet.getRow(1).font = { bold: true };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCE6F1' } };
    rows.forEach((r) => sheet.addRow(r));
    sheet.autoFilter = { from: 'A1', to: 'O1' };
    const buffer = await workbook.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filenameBase}.xlsx"`);
    res.send(Buffer.from(buffer));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/orders/:id', async (req, res) => {
  try {
    const order = await ordersQuery(req.db).where({ 'sitara_orders.id': req.params.id }).first();
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const items = await req.db('sitara_order_items').where({ order_id: req.params.id });
    const razorpayIdByOrder = await razorpayIdsByOrderId(req.db, [order.id]);
    const rzp = razorpayIdByOrder.get(order.id);
    res.json({
      ...mapOrder(order), razorpayId: rzp?.razorpayId || null, isInternationalPayment: rzp?.isInternational || false,
      items: items.map(mapOrderItem),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/sitara/orders — manual order entry (e.g. a GPay/DM sale
// that never went through BigCommerce checkout). bigcommerce_order_id stays
// NULL, source is always 'manual' here — the webhook handler (Phase 2) is
// the only thing that ever sets source:'bigcommerce'.
// Body: { customerId?, status?, notes?, items: [{ productId?, productName, quantity, unitPrice }] }
router.post('/orders', async (req, res) => {
  try {
    const { customerId, status, notes, items } = req.body;
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'At least one item is required' });

    const id = newId('sord');
    const orderNumber = await nextOrderNumber(req.db);
    let total = 0;
    for (const item of items) total += Number(item.quantity) * Number(item.unitPrice || 0);

    await req.db('sitara_orders').insert({
      id, order_number: orderNumber, customer_id: customerId || null,
      status: ORDER_STATUSES.includes(status) ? status : 'awaiting_fulfillment',
      total, source: 'manual', notes: notes || null, created_by: req.user?.userId || null,
    });
    for (const item of items) {
      const lineTotal = Number(item.quantity) * Number(item.unitPrice || 0);
      await req.db('sitara_order_items').insert({
        id: newId('soi'), order_id: id, product_id: item.productId || null,
        product_name: item.productName || 'Item', quantity: item.quantity,
        unit_price: item.unitPrice || 0, line_total: lineTotal,
      });
    }
    const saved = await ordersQuery(req.db).where({ 'sitara_orders.id': id }).first();
    const savedItems = await req.db('sitara_order_items').where({ order_id: id });
    req.io.to(req.company.slug).emit('sitara:order_created', mapOrder(saved));
    res.json({ ...mapOrder(saved), items: savedItems.map(mapOrderItem) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /api/:slug/sitara/orders/:id/status
// Body: { status }
// The one status-change path for every order regardless of source — Phase 2
// extends this SAME handler to also push the change to BigCommerce when
// order.bigcommerce_order_id is set, rather than adding a separate endpoint.
// BigCommerce's write API keys order status by a NUMERIC status_id, not the
// string — these are BigCommerce's documented DEFAULT status ids, but a
// store can have custom statuses with different ids. VERIFY this against
// GET https://api.bigcommerce.com/stores/{store_hash}/v2/order_statuses for
// this specific store before relying on it; don't trust this list blindly.
const BC_STATUS_ID = {
  incomplete: 0, pending: 1, shipped: 2, partially_shipped: 3, refunded: 4,
  cancelled: 5, declined: 6, awaiting_payment: 7, awaiting_pickup: 8,
  awaiting_shipment: 9, completed: 10, awaiting_fulfillment: 11,
  manual_verification_required: 12, disputed: 13, partially_refunded: 14,
};

async function pushStatusToBigCommerce(bcOrderId, status) {
  const statusId = BC_STATUS_ID[status];
  if (statusId === undefined) throw new Error(`No known BigCommerce status_id for "${status}" — verify BC_STATUS_ID against this store's real order statuses.`);
  const res = await fetch(`https://api.bigcommerce.com/stores/${config.bigcommerce.storeHash}/v2/orders/${bcOrderId}`, {
    method: 'PUT',
    headers: { ...bigcommerceApiHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ status_id: statusId }),
  });
  if (!res.ok) throw new Error(`BigCommerce order status push failed (${res.status}): ${await res.text()}`);
}

// POST /api/:slug/sitara/orders/:id/push-to-bigcommerce — manual, human-
// triggered ONLY (automatic pushing was disabled 2026-10-12 after a bad
// detection signal created 53 real duplicate orders on the live store — see
// recoverOrderFromCart's own comment). For a 'recovered' order or one
// flagged bigcommerce_deleted, review it first, THEN call this explicitly.
router.post('/orders/:id/push-to-bigcommerce', async (req, res) => {
  try {
    const order = await req.db('sitara_orders').where({ id: req.params.id }).first();
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.source !== 'recovered' && !order.bigcommerce_deleted) {
      return res.status(400).json({ error: 'This order doesn\'t need a replacement push — it already has a healthy BigCommerce order.' });
    }
    const result = await recreateOnBigCommerceAndNotify(req.db, order.id);
    if (!result.pushed) return res.status(502).json({ error: result.error || 'Push failed' });
    const saved = await ordersQuery(req.db).where('sitara_orders.id', order.id).first();
    req.io.to(req.company.slug).emit('sitara:order_updated', mapOrder(saved));
    res.json({ ...mapOrder(saved), bigcommerceOrderId: result.bigcommerceOrderId, customerEmailed: result.emailed });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/sitara/orders/:id/send-confirmation-email — the actual
// safe, manual-only replacement for automatic BigCommerce recreation
// (2026-10-12): never touches BigCommerce at all, just sends the customer a
// proper confirmation email (order id, items, total, shipping address) via
// our own email system. Works for ANY order, not just a recovered one — the
// real use case is a staff member hitting this whenever a customer writes
// in asking "did my order go through?"
router.post('/orders/:id/send-confirmation-email', async (req, res) => {
  try {
    const order = await req.db('sitara_orders').where({ id: req.params.id }).first();
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const items = await req.db('sitara_order_items').where({ order_id: order.id });
    if (!items.length) return res.status(400).json({ error: 'This order has no items to list in the email.' });
    const customer = order.customer_id ? await req.db('sitara_customers').where({ id: order.customer_id }).first() : null;
    await sendOrderConfirmationEmail(order, items, customer);
    res.json({ sent: true, to: customer.email });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

router.patch('/orders/:id/status', async (req, res) => {
  try {
    const { status } = req.body;
    if (!ORDER_STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${ORDER_STATUSES.join(', ')}` });
    }
    const order = await req.db('sitara_orders').where({ id: req.params.id }).first();
    if (!order) return res.status(404).json({ error: 'Order not found' });

    await req.db('sitara_orders').where({ id: req.params.id }).update({
      status, status_changed_at: new Date(), flagged: 0, updated_at: new Date(),
    });
    const saved = await ordersQuery(req.db).where({ 'sitara_orders.id': req.params.id }).first();
    req.io.to(req.company.slug).emit('sitara:order_updated', mapOrder(saved));

    // Push to BigCommerce for a BigCommerce-sourced order — best-effort: a
    // failure here must never undo the local status change (the local DB is
    // the source of truth for this request), just surface it clearly so the
    // user knows to retry/investigate rather than assuming it round-tripped.
    let bigcommerceSyncError = null;
    if (order.bigcommerce_order_id && config.bigcommerce.enabled) {
      try {
        await pushStatusToBigCommerce(order.bigcommerce_order_id, status);
      } catch (e) {
        console.error(`[sitara] failed to push status to BigCommerce for order ${req.params.id}:`, e.message);
        bigcommerceSyncError = e.message;
      }
    }

    res.json({ ...mapOrder(saved), bigcommerceSyncError });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /api/:slug/sitara/orders/:id/exclude-from-reporting — body: { excluded }
// For a real BigCommerce order (a checkout test, etc.) the merchant can't or
// won't delete from BigCommerce itself — it stays visible and keeps syncing
// normally, it just stops counting toward GET /dashboard's sales figures.
// Deliberately NOT touched by syncBigCommerceOrder's update path, so setting
// this survives every future re-sync of the same order.
router.patch('/orders/:id/exclude-from-reporting', async (req, res) => {
  try {
    const { excluded } = req.body;
    if (typeof excluded !== 'boolean') return res.status(400).json({ error: 'excluded (boolean) is required' });
    await req.db('sitara_orders').where({ id: req.params.id }).update({
      excluded_from_reporting: excluded, updated_at: new Date(),
    });
    const saved = await ordersQuery(req.db).where({ 'sitara_orders.id': req.params.id }).first();
    if (!saved) return res.status(404).json({ error: 'Order not found' });
    req.io.to(req.company.slug).emit('sitara:order_updated', mapOrder(saved));
    res.json(mapOrder(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Dashboard ──────────────────────────────────────────────────────────────────
router.get('/dashboard', async (req, res) => {
  try {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

    const allOrders = await req.db('sitara_orders').select('id', 'total', 'status', 'created_at', 'excluded_from_reporting');
    // Only a genuinely paid/confirmed order counts as a "sale" — excludes
    // incomplete (abandoned cart, no payment ever happened), pending,
    // awaiting_payment, declined, cancelled, refunded, partially_refunded,
    // disputed, and manual_verification_required.
    const REAL_SALE_STATUSES = [
      'awaiting_fulfillment', 'awaiting_shipment', 'awaiting_pickup',
      'partially_shipped', 'shipped', 'completed', 'verified',
    ];
    // excluded_from_reporting: a real BigCommerce order (e.g. a checkout
    // test) the merchant can't/won't delete from BigCommerce, so it keeps
    // syncing — flagged out of every figure below instead.
    const countedOrders = allOrders.filter((o) => REAL_SALE_STATUSES.includes(o.status) && !o.excluded_from_reporting);
    const totalSales = countedOrders.reduce((sum, o) => sum + Number(o.total || 0), 0);
    const monthSales = countedOrders
      .filter((o) => new Date(o.created_at) >= monthStart)
      .reduce((sum, o) => sum + Number(o.total || 0), 0);
    // Same stale-first ordering as GET /orders — pulled un-limited then cut
    // to 10 after sorting, so a stale order doesn't get pushed out of the
    // dashboard's recent list just because 10 newer orders arrived since.
    const recentOrdersRaw = await ordersQuery(req.db)
      .where('sitara_orders.excluded_from_reporting', false)
      .orderBy('sitara_orders.created_at', 'desc').limit(50);
    const recentOrders = recentOrdersRaw.map(mapOrder).sort((a, b) => {
      if (a.isStale !== b.isStale) return a.isStale ? -1 : 1;
      if (a.isStale && b.isStale) return new Date(a.statusChangedAt) - new Date(b.statusChangedAt);
      return 0;
    }).slice(0, 10);
    const pendingOrders = countedOrders.filter((o) => o.status !== 'completed');

    const products = await req.db('sitara_products').select('stock');
    const stockOnHand = products.reduce((sum, p) => sum + Number(p.stock || 0), 0);

    // Best-sellers — grouped by product_name (not product_id) since a
    // BigCommerce line item without a matched catalog product still has a
    // real name and should still count; joining on product_id alone would
    // silently drop those.
    const topProducts = await req.db('sitara_order_items')
      .join('sitara_orders', 'sitara_order_items.order_id', 'sitara_orders.id')
      .where('sitara_orders.excluded_from_reporting', false)
      .select('sitara_order_items.product_name')
      .sum('sitara_order_items.quantity as totalQuantity')
      .sum('sitara_order_items.line_total as totalRevenue')
      .groupBy('sitara_order_items.product_name')
      .orderBy('totalQuantity', 'desc')
      .limit(10);

    // Region/location breakdown — grouped by the linked customer's city.
    // Orders with no linked customer or no city on file are excluded rather
    // than lumped into a misleading "unknown" bucket.
    const topRegions = await req.db('sitara_orders')
      .join('sitara_customers', 'sitara_orders.customer_id', 'sitara_customers.id')
      .whereNotNull('sitara_customers.city')
      .where('sitara_orders.excluded_from_reporting', false)
      .select('sitara_customers.city as city')
      .count('sitara_orders.id as orderCount')
      .sum('sitara_orders.total as revenue')
      .groupBy('sitara_customers.city')
      .orderBy('revenue', 'desc')
      .limit(10);

    res.json({
      recentSales: recentOrders,
      totalSales,
      totalSalesThisMonth: monthSales,
      orderCount: countedOrders.length,
      totalExpenses: 0, // no expense-tracking source yet in Phase 1 — reserved for a later pass
      stockOnHand,
      pendingOrderCount: pendingOrders.length,
      topProducts: topProducts.map((p) => ({
        productName: p.product_name,
        totalQuantity: Number(p.totalQuantity || 0),
        totalRevenue: Number(p.totalRevenue || 0),
      })),
      topRegions: topRegions.map((r) => ({
        city: r.city,
        orderCount: Number(r.orderCount || 0),
        revenue: Number(r.revenue || 0),
      })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Exposed as a property on the router (not a separate named export) so
// `require('./routes/sitara')` still works exactly as every other route file
// expects (a bare Express router) — scripts/backfillBigCommerceOrders.js is
// the one place that needs this function directly, reusing the exact same
// sync logic the webhook uses rather than a second copy of it.
router.syncBigCommerceOrder = syncBigCommerceOrder;
router.listAllBigCommerceOrderIds = listAllBigCommerceOrderIds;
// Same reasoning — src/sitaraRazorpayScheduler.js reuses these directly for
// the scheduled backfill rather than a second copy of the Razorpay sync logic.
router.listAllRazorpayPayments = listAllRazorpayPayments;
router.syncRazorpayPayment = syncRazorpayPayment;
// Same reasoning — exposed for direct reuse/testing, same as the BigCommerce
// equivalents above.
router.syncShopifyOrder = syncShopifyOrder;
router.fetchShopifyOrder = fetchShopifyOrder;
router.listAllShopifyOrderIds = listAllShopifyOrderIds;

module.exports = router;
