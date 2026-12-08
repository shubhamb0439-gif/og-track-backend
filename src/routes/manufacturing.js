const express = require('express');
const router = express.Router();
const { recomputeItemStock, consumeStockFIFO, createLot, distributeConsumptionAcrossUnits } = require('../utils/stockLots');
const { parsePendingDetails, mapAssembly, toDateOnly } = require('../utils/mfgAssemblyMap');
const { verifyToken } = require('../utils/auth');

// ── Assembly date + created-by helpers ────────────────────────────────────────

// Today's date on the server's local clock, as 'YYYY-MM-DD'.
function localDateString(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Validates an assemblyDate from the request. Returns { date: 'YYYY-MM-DD' },
// { date: null } when not given, or { error }. Kept as a plain string so it is
// saved to the DATE column with no timezone conversion.
function parseAssemblyDate(value) {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return { date: null };
  const s = typeof value === 'string' ? value.trim() : '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const d = m && new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (!m || d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    return { error: 'Assembly date must be a valid date in YYYY-MM-DD format.' };
  }
  // Up to 1 day ahead of today is allowed for timezone differences.
  if (s > localDateString(new Date(Date.now() + 24 * 60 * 60 * 1000))) {
    return { error: 'Assembly date cannot be in the future.' };
  }
  return { date: s };
}

// dbo.mfg_assemblies.assembly_date is added by
// sql/patch_mfg_assemblies_assembly_date.sql, which is run per
// tenant database. Until it has been run on a tenant, assemblies there keep
// working exactly as before (the date just isn't stored). A "yes" is cached
// per company; a "no" is re-checked so the date starts saving as soon as the
// patch is run, with no restart.
const assemblyDateColumnByCompany = new Map();
async function hasAssemblyDateColumn(req) {
  const key = req.company?.slug;
  if (assemblyDateColumnByCompany.get(key)) return true;
  const exists = await req.db.schema.hasColumn('mfg_assemblies', 'assembly_date');
  if (exists) assemblyDateColumnByCompany.set(key, true);
  else console.warn(`[manufacturing] mfg_assemblies.assembly_date missing for company=${key} — run sql/patch_mfg_assemblies_assembly_date.sql`);
  return exists;
}

// The logged-in user's id. These routes are mounted without requireAuth, so
// req.user is never set; read the same Bearer token requireAuth verifies.
// Only trusted if it is valid, belongs to this company, and the user exists
// in this tenant's users table (created_by has a FK to dbo.users).
async function requestUserId(req) {
  let userId = req.user?.userId || req.auth?.userId || null;
  if (!userId) {
    const header = req.headers?.authorization || '';
    if (!header.startsWith('Bearer ')) return null;
    try {
      const payload = verifyToken(header.slice(7));
      if (payload.slug && req.company?.slug && payload.slug !== req.company.slug) return null;
      userId = payload.userId || null;
    } catch { return null; }
  }
  if (!userId) return null;
  const user = await req.db('users').where({ id: userId }).first();
  return user ? userId : null;
}

async function nextSerialUnitNumber(db, itemId) {
  const last = await db('inv_purchase_serial_units').where({ item_id: itemId }).orderBy('unit_number', 'desc').first();
  return last ? last.unit_number + 1 : 1;
}

// Batched enrichment for a set of mfg_assembly_purchase_links rows (which may
// belong to several different assemblies at once — see GET /assemblies below)
// into the shape the frontend actually wants: real PO number/vendor/status,
// the linked component's name, and that component's current received
// quantity on that PO (so the frontend can show "3 of 5 received" without a
// second round trip). Carries `assemblyId` on each entry so a multi-assembly
// caller can group by it afterward; single-assembly callers just strip it.
// A link whose purchase has since been deleted is silently skipped — the
// link row itself is kept for history (per spec), there's just nothing left
// to render for it here.
async function enrichPurchaseLinks(db, links) {
  if (!links.length) return [];
  const purchaseIds = [...new Set(links.map((l) => l.purchase_id))];
  const purchases = await db('inv_purchases').whereIn('id', purchaseIds);
  const purchaseById = new Map(purchases.map((p) => [p.id, p]));
  const vendorIds = [...new Set(purchases.map((p) => p.vendor_id).filter(Boolean))];
  const vendors = vendorIds.length ? await db('inv_vendors').whereIn('id', vendorIds) : [];
  const vendorNameById = new Map(vendors.map((v) => [v.id, v.name]));
  const purchaseItems = purchaseIds.length ? await db('inv_purchase_items').whereIn('purchase_id', purchaseIds) : [];
  const componentItemIds = [...new Set(links.map((l) => l.component_item_id).filter(Boolean))];
  const componentItems = componentItemIds.length ? await db('inv_items').whereIn('id', componentItemIds) : [];
  const componentNameById = new Map(componentItems.map((i) => [i.id, i.name]));

  const result = [];
  for (const l of links) {
    const purchase = purchaseById.get(l.purchase_id);
    if (!purchase) continue;
    let quantityReceived = null;
    if (l.component_item_id) {
      const line = purchaseItems.find((pi) => pi.purchase_id === l.purchase_id && pi.item_id === l.component_item_id);
      quantityReceived = line ? Number(line.quantity_received || 0) : null;
    }
    result.push({
      linkId: l.id, assemblyId: l.assembly_id, purchaseId: purchase.id, poNumber: purchase.po_number,
      vendorName: vendorNameById.get(purchase.vendor_id) || null,
      status: purchase.status,
      componentItemId: l.component_item_id,
      componentName: l.component_item_id ? (componentNameById.get(l.component_item_id) || l.component_item_id) : null,
      quantityLinked: l.quantity != null ? Number(l.quantity) : null,
      quantityReceived,
    });
  }
  return result;
}

// Mirrors routes/inventory.js's own mapPurchase exactly — duplicated rather
// than imported across route files (same precedent as this file's existing
// partial 'inv:item_updated' emits) so a purchase-link change here can emit
// the real 'inv:purchase_updated' shape the Purchases page already expects.
function mapPurchaseForSocket(r) {
  return r && {
    id: r.id, poNumber: r.po_number, vendorId: r.vendor_id, status: r.status,
    orderDate: r.order_date, expectedDate: r.expected_date,
    receivedDate: r.received_date, invoiceNumber: r.invoice_number,
    currency: r.currency, notes: r.notes, createdBy: r.created_by,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

// ── Row mappers ────────────────────────────────────────────────────────────────
const mapBom = (r) => r && ({
  id: r.id, name: r.name, productItemId: r.product_item_id, notes: r.notes,
  createdAt: r.created_at, updatedAt: r.updated_at,
});
const mapBomLine = (r) => r && ({
  id: r.id, bomId: r.bom_id, componentItemId: r.component_item_id,
  quantityPerUnit: Number(r.quantity_per_unit),
});
const mapAssemblyUnit = (r) => r && ({
  id: r.id, assemblyId: r.assembly_id, unitNumber: r.unit_number,
  serialNumber: r.serial_number, outputLotId: r.output_lot_id,
  sold: !!r.sold, createdAt: r.created_at,
});
const mapAssemblyItem = (r) => r && ({
  id: r.id, assemblyId: r.assembly_id, assemblyUnitId: r.assembly_unit_id,
  componentItemId: r.component_item_id, consumedLotId: r.consumed_lot_id,
  quantity: Number(r.quantity), consumedUnitId: r.consumed_unit_id,
  consumedSerialUnitId: r.consumed_serial_unit_id,
});

// ── BOMs ──────────────────────────────────────────────────────────────────────

router.get('/boms', async (req, res) => {
  try {
    const rows = await req.db('mfg_boms').orderBy('name', 'asc');
    res.json(rows.map(mapBom));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/:slug/manufacturing/boms/:id
// manufacturingPrice: sum across every line of (component's current avg_cost
// * quantityPerUnit) — the production cost of ONE finished unit under this
// BOM, computed live from inv_items.avg_cost (the same maintained
// weighted-average cost every other stock-cost figure in the app already
// uses — see src/utils/stockLots.js's recomputeItemStock), not stored on the
// BOM itself so it always reflects each component's current cost.
router.get('/boms/:id', async (req, res) => {
  try {
    const detail = await loadBomDetail(req.db, req.params.id);
    if (!detail) return res.status(404).json({ error: 'BOM not found' });
    res.json(detail);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// The GET /boms/:id response for one BOM (null if it doesn't exist) — also
// returned by POST /boms/:id/duplicate.
async function loadBomDetail(db, bomId) {
  const bom = await db('mfg_boms').where({ id: bomId }).first();
  if (!bom) return null;
  const lines = await db('mfg_bom_lines').where({ bom_id: bomId });
  const componentIds = [...new Set(lines.map(l => l.component_item_id))];
  const components = componentIds.length ? await db('inv_items').whereIn('id', componentIds) : [];
  const costById = Object.fromEntries(components.map(c => [c.id, Number(c.avg_cost || 0)]));
  const manufacturingPrice = lines.reduce((sum, l) => sum + Number(l.quantity_per_unit) * (costById[l.component_item_id] || 0), 0);

  // componentItemName/componentSerialTracked let the Build Assembly form
  // know, without a second round trip, which lines need a serial-number
  // input per physical piece (see POST /assemblies's componentSerials).
  const componentById = Object.fromEntries(components.map(c => [c.id, c]));
  const enrichedLines = lines.map(l => ({
    ...mapBomLine(l),
    componentItemName: componentById[l.component_item_id]?.name || null,
    componentSerialTracked: !!componentById[l.component_item_id]?.serial_tracked,
  }));
  return { ...mapBom(bom), manufacturingPrice, lines: enrichedLines };
}

router.post('/boms', async (req, res) => {
  try {
    const { name, productItemId, notes, lines } = req.body;
    if (!name || !productItemId) return res.status(400).json({ error: 'name and productItemId are required' });
    // Lines are optional at creation time — the BOM Builder's two-panel flow
    // creates an empty BOM first, then components get added one at a time
    // via "+ Add Component", so requiring a line up front just forces every
    // caller (including this app's own frontend) into an awkward placeholder
    // insert-then-clear dance.
    const product = await req.db('inv_items').where({ id: productItemId }).first();
    if (!product) return res.status(400).json({ error: 'Product item not found' });

    // One BOM per finished good (mfg_boms.product_item_id is UNIQUE) — check
    // up front so the person gets a clear message pointing at the existing
    // BOM, instead of a raw SQL constraint-violation error.
    const existing = await req.db('mfg_boms').where({ product_item_id: productItemId }).first();
    if (existing) {
      return res.status(400).json({ error: `"${product.name}" already has a BOM ("${existing.name}") — edit that one instead of creating a second.` });
    }

    const id = 'bom_' + Date.now();
    await req.db('mfg_boms').insert({
      id, name, product_item_id: productItemId,
      notes: notes || null, created_by: req.user?.userId || null,
    });
    for (const line of (lines || [])) {
      if (!line.componentItemId || !line.quantityPerUnit) continue;
      await req.db('mfg_bom_lines').insert({
        id: 'boml_' + Date.now() + Math.random().toString(36).slice(2, 6),
        bom_id: id, component_item_id: line.componentItemId,
        quantity_per_unit: line.quantityPerUnit,
      });
    }
    const saved = await req.db('mfg_boms').where({ id }).first();
    const savedLines = await req.db('mfg_bom_lines').where({ bom_id: id });
    req.io.to(req.company.slug).emit('mfg:bom_created', mapBom(saved));
    res.json({ ...mapBom(saved), lines: savedLines.map(mapBomLine) });
  } catch (e) {
    // Safety net in case of a race (two requests for the same product
    // landing between the pre-check and the insert) — translate the raw
    // SQL unique-constraint message into something readable.
    if (/UQ_mfg_boms_product/i.test(e.message)) {
      return res.status(400).json({ error: 'This item already has a BOM. Refresh and edit the existing one instead.' });
    }
    res.status(500).json({ error: e.message });
  }
});

// Name rules shared by PATCH /boms/:id and POST /boms/:id/duplicate.
function cleanBomName(v) {
  const name = v == null ? '' : String(v).trim();
  if (!name) return { error: 'name cannot be empty' };
  if (name.length > 200) return { error: 'name must be 200 characters or fewer' };
  return { name };
}

// Checks a finished good for a BOM: it must exist, must not be one of the
// BOM's own components, and must not already have a different BOM
// (mfg_boms.product_item_id is UNIQUE — one BOM per finished good).
// Returns null when OK, else { error, code? }.
async function checkFinishedGood(db, productItemId, componentItemIds, ownBomId) {
  const product = await db('inv_items').where({ id: productItemId }).first();
  if (!product) return { error: 'Product item not found' };
  if (componentItemIds.includes(productItemId)) {
    return { error: `"${product.name}" is one of this BOM's components, so it can't also be its finished good.` };
  }
  const other = await db('mfg_boms').where({ product_item_id: productItemId }).whereNot({ id: ownBomId || '' }).first();
  if (other) {
    return { error: `"${product.name}" already has a BOM ("${other.name}") — each finished good can only have one BOM.`, code: 'PRODUCT_HAS_BOM' };
  }
  return null;
}

router.patch('/boms/:id', async (req, res) => {
  try {
    const bom = await req.db('mfg_boms').where({ id: req.params.id }).first();
    if (!bom) return res.status(404).json({ error: 'BOM not found' });
    const { name, notes, lines, productItemId } = req.body;
    const updates = { updated_at: new Date() };
    if (name !== undefined) {
      const n = cleanBomName(name);
      if (n.error) return res.status(400).json({ error: n.error });
      updates.name = n.name;
    }
    if (notes !== undefined) updates.notes = notes;

    // Changing the finished good: blocked once assemblies have been built
    // from this BOM (mfg_assemblies.bom_id, ignoring reversed ones — same
    // rule DELETE /boms/:id uses), since their units/stock are recorded
    // against the old finished good.
    if (productItemId !== undefined && productItemId !== bom.product_item_id) {
      if (!productItemId) return res.status(400).json({ error: 'productItemId cannot be empty' });
      const built = await req.db('mfg_assemblies').where({ bom_id: bom.id }).whereNot({ status: 'reversed' }).first();
      if (built) {
        return res.status(400).json({ error: "This BOM already has assemblies built, so its finished good can't be changed. Duplicate it instead.", code: 'BOM_HAS_ASSEMBLIES' });
      }
      const componentIds = Array.isArray(lines)
        ? lines.filter(l => l.componentItemId && l.quantityPerUnit).map(l => l.componentItemId)
        : (await req.db('mfg_bom_lines').where({ bom_id: bom.id })).map(l => l.component_item_id);
      const problem = await checkFinishedGood(req.db, productItemId, componentIds, bom.id);
      if (problem) return res.status(400).json({ error: problem.error, ...(problem.code ? { code: problem.code } : {}) });
      updates.product_item_id = productItemId;
    }

    // Header + lines in one transaction (a failure changes nothing).
    await req.db.transaction(async (trx) => {
      await trx('mfg_boms').where({ id: req.params.id }).update(updates);
      if (Array.isArray(lines)) {
        await trx('mfg_bom_lines').where({ bom_id: req.params.id }).delete();
        for (const line of lines) {
          if (!line.componentItemId || !line.quantityPerUnit) continue;
          await trx('mfg_bom_lines').insert({
            id: 'boml_' + Date.now() + Math.random().toString(36).slice(2, 6),
            bom_id: req.params.id, component_item_id: line.componentItemId,
            quantity_per_unit: line.quantityPerUnit,
          });
        }
      }
    });
    const saved = await req.db('mfg_boms').where({ id: req.params.id }).first();
    const savedLines = await req.db('mfg_bom_lines').where({ bom_id: req.params.id });
    req.io.to(req.company.slug).emit('mfg:bom_updated', mapBom(saved));
    res.json({ ...mapBom(saved), lines: savedLines.map(mapBomLine) });
  } catch (e) {
    if (/UQ_mfg_boms_product/i.test(e.message)) {
      return res.status(400).json({ error: 'That item already has a BOM. Refresh and try again.', code: 'PRODUCT_HAS_BOM' });
    }
    res.status(500).json({ error: e.message });
  }
});

// POST /boms/:id/duplicate — copy a BOM (notes + every component line, with
// new ids) as a new BOM, in one transaction. Body (optional):
// { name, productItemId } — defaults: "<original name> (Copy)" and the
// original's finished good. Assemblies / build history are NOT copied.
// NOTE: mfg_boms.product_item_id is UNIQUE (one BOM per finished good), so
// until that constraint is relaxed, keeping the original's finished good is
// rejected with a clear 400 — the copy needs a finished good with no BOM.
router.post('/boms/:id/duplicate', async (req, res) => {
  try {
    const source = await req.db('mfg_boms').where({ id: req.params.id }).first();
    if (!source) return res.status(404).json({ error: 'BOM not found' });
    const b = req.body || {};

    let name;
    if (b.name !== undefined && b.name !== null && String(b.name).trim() !== '') {
      const n = cleanBomName(b.name);
      if (n.error) return res.status(400).json({ error: n.error });
      name = n.name;
    } else {
      name = `${source.name.slice(0, 200 - ' (Copy)'.length)} (Copy)`;
    }
    const productItemId = b.productItemId || source.product_item_id;

    const sourceLines = await req.db('mfg_bom_lines').where({ bom_id: source.id });
    const problem = await checkFinishedGood(req.db, productItemId, sourceLines.map(l => l.component_item_id), null);
    if (problem) {
      const sameProduct = productItemId === source.product_item_id;
      return res.status(400).json({
        error: sameProduct
          ? `${problem.error} Choose a different finished good for the copy.`
          : problem.error,
        ...(problem.code ? { code: problem.code } : {}),
      });
    }

    const id = 'bom_' + Date.now() + Math.random().toString(36).slice(2, 6);
    await req.db.transaction(async (trx) => {
      await trx('mfg_boms').insert({
        id, name, product_item_id: productItemId,
        notes: source.notes || null, created_by: req.user?.userId || null,
      });
      for (const l of sourceLines) {
        await trx('mfg_bom_lines').insert({
          id: 'boml_' + Date.now() + Math.random().toString(36).slice(2, 6),
          bom_id: id, component_item_id: l.component_item_id,
          quantity_per_unit: l.quantity_per_unit,
        });
      }
    });

    const saved = await req.db('mfg_boms').where({ id }).first();
    req.io.to(req.company.slug).emit('mfg:bom_created', mapBom(saved));
    res.json(await loadBomDetail(req.db, id));
  } catch (e) {
    if (/UQ_mfg_boms_product/i.test(e.message)) {
      return res.status(400).json({ error: 'That item already has a BOM. Refresh and try again.', code: 'PRODUCT_HAS_BOM' });
    }
    res.status(500).json({ error: e.message });
  }
});

router.delete('/boms/:id', async (req, res) => {
  try {
    // A reversed assembly is this app's soft-delete for assemblies (see
    // GET /assemblies, which already excludes them) — it shouldn't still
    // count as "this BOM has history" once its stock effects are undone and
    // its units/items are gone. Only a still-active assembly should block
    // deleting the BOM it was built from.
    const inUse = await req.db('mfg_assemblies').where({ bom_id: req.params.id }).whereNot({ status: 'reversed' }).first();
    if (inUse) return res.status(400).json({ error: 'This BOM has active assembly history and cannot be deleted.' });
    await req.db('mfg_bom_lines').where({ bom_id: req.params.id }).delete();
    // Reversed assemblies for this BOM still exist as rows (they're not
    // hard-deleted, just marked reversed) — clear their bom_id reference so
    // deleting the BOM doesn't hit FK_mfg_asm_bom.
    await req.db('mfg_assemblies').where({ bom_id: req.params.id, status: 'reversed' }).update({ bom_id: null });
    await req.db('mfg_boms').where({ id: req.params.id }).delete();
    req.io.to(req.company.slug).emit('mfg:bom_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// GET /api/:slug/manufacturing/boms/:id/check?quantity=N
router.get('/boms/:id/check', async (req, res) => {
  try {
    const bom = await req.db('mfg_boms').where({ id: req.params.id }).first();
    if (!bom) return res.status(404).json({ error: 'BOM not found' });
    const quantity = Number(req.query.quantity || 1);
    const lines = await req.db('mfg_bom_lines').where({ bom_id: req.params.id });
    const results = [];
    for (const line of lines) {
      const item = await req.db('inv_items').where({ id: line.component_item_id }).first();
      const required = Number(line.quantity_per_unit) * quantity;
      const available = Number(item?.stock || 0);
      results.push({
        componentItemId: line.component_item_id,
        componentName: item?.name || 'Unknown',
        required, available, sufficient: available >= required,
      });
    }
    res.json({ quantity, canBuild: results.every(r => r.sufficient), lines: results });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Assemblies ────────────────────────────────────────────────────────────────

// Shared by GET /boms/:id/vendor-check (a BOM's saved lines) and
// POST /components/vendor-check (an ad-hoc list — see resolveComponentOverrides
// below) — same per-component vendor/lot breakdown either way.
// vendors[].sufficient describes ONLY that one vendor's own lot(s) —
// informational, e.g. "prefer sourcing this build from Vendor A's batch." It
// is NOT whether the build can proceed; a component can be fully available
// by pooling several vendors' partial lots even when no single one covers it
// alone. `sufficient` at the top level (based on totalAvailable, matching
// what POST /assemblies actually enforces) is the one that answers that —
// this endpoint used to also expose anyVendorSufficient (single-vendor
// coverage) at the top level, which invited exactly that confusion and has
// been removed.
async function computeVendorCheckResults(db, lines, quantity) {
  const results = [];
  for (const line of lines) {
    const item = await db('inv_items').where({ id: line.component_item_id }).first();
    const required = Number(line.quantity_per_unit) * quantity;
    const lots = await db('inv_stock_lots')
      .where({ item_id: line.component_item_id })
      .andWhere('quantity_remaining', '>', 0);
    const byVendor = {};
    for (const lot of lots) {
      const key = lot.vendor_id || '__unassigned__';
      byVendor[key] = (byVendor[key] || 0) + Number(lot.quantity_remaining);
    }
    const vendorRows = await db('inv_vendors').whereIn('id', Object.keys(byVendor).filter(k => k !== '__unassigned__'));
    const vendorName = (id) => vendorRows.find(v => v.id === id)?.name;
    const vendors = Object.entries(byVendor).map(([vendorId, available]) => ({
      vendorId: vendorId === '__unassigned__' ? null : vendorId,
      vendorName: vendorId === '__unassigned__' ? 'Unassigned stock' : (vendorName(vendorId) || 'Unknown vendor'),
      available, sufficient: available >= required,
    })).sort((a, b) => b.available - a.available);
    const totalAvailable = Number(item?.stock || 0);
    results.push({
      componentItemId: line.component_item_id,
      componentName: item?.name || 'Unknown',
      required,
      totalAvailable,
      sufficient: totalAvailable >= required,
      vendors,
    });
  }
  return { quantity, canBuild: results.every((r) => r.sufficient), lines: results };
}

// Validates and normalizes an ad-hoc component list for ONE assembly build —
// lets a build use a DIFFERENT set of components/quantities than its BOM's
// own lines (added, removed, or requantified just for this batch — see
// POST /assemblies's `componentOverrides`), without ever touching the BOM
// itself. Returns { lines } (component_item_id/quantity_per_unit shape,
// matching mfg_bom_lines rows) on success, or { error } on a validation
// problem. `rawOverrides` is the request-body shape:
// [{ componentItemId, quantityPerUnit }, ...].
async function resolveComponentOverrides(db, rawOverrides) {
  const seen = new Set();
  const lines = [];
  for (const line of rawOverrides) {
    if (!line || !line.componentItemId) return { error: 'Each component needs a componentItemId' };
    const qty = Number(line.quantityPerUnit);
    if (!Number.isFinite(qty) || qty <= 0) {
      return { error: `Component ${line.componentItemId} needs a positive quantityPerUnit` };
    }
    if (seen.has(line.componentItemId)) {
      return { error: 'The same component appears twice in the list — combine them into one line instead.' };
    }
    seen.add(line.componentItemId);
    const item = await db('inv_items').where({ id: line.componentItemId }).first();
    if (!item) return { error: `Component item not found: ${line.componentItemId}` };
    lines.push({ component_item_id: line.componentItemId, quantity_per_unit: qty });
  }
  return { lines };
}

// Reads this assembly's own edited component list (see POST /assemblies'
// componentOverrides), if it recorded one, else falls back to the lines
// passed in (typically the BOM's current lines) — the same precedence
// POST /assemblies/:id/build uses when actually consuming stock.
function linesForOnHoldAssembly(asm, fallbackLines) {
  const pending = parsePendingDetails(asm.pending_details);
  if (pending?.componentOverrides?.length) {
    return pending.componentOverrides.map((o) => ({
      component_item_id: o.componentItemId, quantity_per_unit: Number(o.quantityPerUnit),
    }));
  }
  return fallbackLines || [];
}

// GET /api/:slug/manufacturing/boms/:id/vendor-check?quantity=N
// Per-component breakdown of which vendors currently have lot stock remaining
// — informational only (which vendor's batch this build would draw from),
// NOT a gate on whether the build can proceed. Consumption itself stays
// FIFO-pooled across ALL vendors' lots regardless of any single one's
// coverage (see POST /assemblies below); this endpoint doesn't change that.
router.get('/boms/:id/vendor-check', async (req, res) => {
  try {
    const bom = await req.db('mfg_boms').where({ id: req.params.id }).first();
    if (!bom) return res.status(404).json({ error: 'BOM not found' });
    const quantity = Number(req.query.quantity || 1);
    const lines = await req.db('mfg_bom_lines').where({ bom_id: req.params.id });
    res.json(await computeVendorCheckResults(req.db, lines, quantity));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/manufacturing/components/vendor-check
// Same shape/logic as GET /boms/:id/vendor-check above, but for an AD-HOC
// component list instead of a BOM's saved lines — lets the Create Assembly
// screen preview "will draw from" / shortages live while a component is
// being added, removed, or requantified for this one build (see
// POST /assemblies's componentOverrides), before anything is submitted.
// Body: { lines: [{ componentItemId, quantityPerUnit }], quantity }
router.post('/components/vendor-check', async (req, res) => {
  try {
    const quantity = Number(req.body.quantity || 1);
    const rawLines = Array.isArray(req.body.lines) ? req.body.lines : [];
    if (!rawLines.length) return res.status(400).json({ error: 'At least one component line is required' });
    const resolved = await resolveComponentOverrides(req.db, rawLines);
    if (resolved.error) return res.status(400).json({ error: resolved.error });
    res.json(await computeVendorCheckResults(req.db, resolved.lines, quantity));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/assemblies', async (req, res) => {
  try {
    // A 'reversed' assembly is this app's soft-delete — once reversed it
    // shouldn't keep appearing in the list (its stock effects are undone
    // and its units/items are gone), same as any other deleted record.
    // Pass ?includeReversed=1 to see them anyway (e.g. an audit view).
    // on_hold assemblies ARE included by default (not reversed), per the
    // on-hold feature's own requirement.
    let q = req.db('mfg_assemblies');
    if (!req.query.includeReversed) q = q.whereNot({ status: 'reversed' });
    // Newest assembly date first, then newest created. Rows without an
    // assembly_date sort by the date they were created (same as the
    // assemblyDate they show).
    const rows = await (await hasAssemblyDateColumn(req)
      ? q.orderByRaw('COALESCE(assembly_date, CAST(created_at AS DATE)) DESC, created_at DESC')
      : q.orderBy('created_at', 'desc'));

    // Batched shortage calc for every on_hold row — ONE query for all their
    // BOM lines' components' stock, not one query per assembly.
    const onHoldRows = rows.filter(r => r.status === 'on_hold');
    const shortagesByAssembly = new Map();
    if (onHoldRows.length) {
      const bomIds = [...new Set(onHoldRows.map(r => r.bom_id).filter(Boolean))];
      const allBomLines = bomIds.length ? await req.db('mfg_bom_lines').whereIn('bom_id', bomIds) : [];
      const linesByBom = new Map();
      for (const l of allBomLines) {
        if (!linesByBom.has(l.bom_id)) linesByBom.set(l.bom_id, []);
        linesByBom.get(l.bom_id).push(l);
      }
      // Per-row effective lines: this assembly's own edited component list
      // (componentOverrides) if it recorded one, else its BOM's lines — same
      // precedence POST /assemblies/:id/build uses.
      const linesByAssembly = new Map();
      for (const r of onHoldRows) linesByAssembly.set(r.id, linesForOnHoldAssembly(r, linesByBom.get(r.bom_id)));

      const componentItemIds = [...new Set([...linesByAssembly.values()].flat().map(l => l.component_item_id))];
      const items = componentItemIds.length ? await req.db('inv_items').whereIn('id', componentItemIds) : [];
      const itemById = new Map(items.map(i => [i.id, i]));

      for (const r of onHoldRows) {
        const lines = linesByAssembly.get(r.id) || [];
        const shortages = [];
        for (const line of lines) {
          const item = itemById.get(line.component_item_id);
          const required = Number(line.quantity_per_unit) * Number(r.quantity_built);
          const available = Number(item?.stock || 0);
          if (available < required) {
            shortages.push({
              componentItemId: line.component_item_id, componentName: item?.name || line.component_item_id,
              required, available, missing: required - available,
            });
          }
        }
        shortagesByAssembly.set(r.id, shortages);
      }
    }

    // Batched linked-purchases lookup for every on_hold row — ONE set of
    // queries for every link across every on-hold assembly, not one per
    // assembly (same batching discipline as the shortage calc above).
    const linkedPurchasesByAssembly = new Map();
    if (onHoldRows.length) {
      const onHoldIds = onHoldRows.map((r) => r.id);
      const links = await req.db('mfg_assembly_purchase_links').whereIn('assembly_id', onHoldIds);
      const enriched = await enrichPurchaseLinks(req.db, links);
      for (const entry of enriched) {
        if (!linkedPurchasesByAssembly.has(entry.assemblyId)) linkedPurchasesByAssembly.set(entry.assemblyId, []);
        linkedPurchasesByAssembly.get(entry.assemblyId).push(entry);
      }
    }

    res.json(rows.map((r) => {
      const mapped = mapAssembly(r);
      if (r.status !== 'on_hold') return { ...mapped, shortages: null, readyToBuild: null, linkedPurchases: null };
      const shortages = shortagesByAssembly.get(r.id) || [];
      return {
        ...mapped, shortages, readyToBuild: shortages.length === 0,
        linkedPurchases: (linkedPurchasesByAssembly.get(r.id) || []).map(({ assemblyId, ...rest }) => rest),
      };
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/:slug/manufacturing/assemblies/shortages — every missing
// component across every on-hold assembly, grouped by item with a total
// missing quantity. Registered BEFORE GET /assemblies/:id so "shortages"
// itself is never swallowed as an :id value (same convention as
// GET /orders/export in routes/sitara.js).
router.get('/assemblies/shortages', async (req, res) => {
  try {
    const onHold = await req.db('mfg_assemblies').where({ status: 'on_hold' });
    if (!onHold.length) return res.json({ items: [] });
    const bomIds = [...new Set(onHold.map(a => a.bom_id).filter(Boolean))];
    const allBomLines = bomIds.length ? await req.db('mfg_bom_lines').whereIn('bom_id', bomIds) : [];
    const linesByBom = new Map();
    for (const l of allBomLines) {
      if (!linesByBom.has(l.bom_id)) linesByBom.set(l.bom_id, []);
      linesByBom.get(l.bom_id).push(l);
    }
    // Per-row effective lines: this assembly's own edited component list
    // (componentOverrides) if it recorded one, else its BOM's lines.
    const linesByAssembly = new Map();
    for (const asm of onHold) linesByAssembly.set(asm.id, linesForOnHoldAssembly(asm, linesByBom.get(asm.bom_id)));

    const componentItemIds = [...new Set([...linesByAssembly.values()].flat().map(l => l.component_item_id))];
    const items = componentItemIds.length ? await req.db('inv_items').whereIn('id', componentItemIds) : [];
    const itemById = new Map(items.map(i => [i.id, i]));

    // Max, not sum: on-hold assemblies compete for the SAME stock as it
    // trickles in — if two on-hold assemblies each need 5 of an item and
    // only 3 exist, the real gap to close is 2 more (the first one buildable
    // unlocks the second), not 10. This matches what "how much more do I
    // need to buy" actually means for someone restocking.
    const missingByItem = new Map();
    for (const asm of onHold) {
      const lines = linesByAssembly.get(asm.id) || [];
      for (const line of lines) {
        const item = itemById.get(line.component_item_id);
        const required = Number(line.quantity_per_unit) * Number(asm.quantity_built);
        const available = Number(item?.stock || 0);
        const missing = required - available;
        if (missing <= 0) continue;
        const existing = missingByItem.get(line.component_item_id);
        if (!existing || missing > existing.missing) {
          missingByItem.set(line.component_item_id, {
            componentItemId: line.component_item_id, componentName: item?.name || line.component_item_id,
            available, missing,
          });
        }
      }
    }
    res.json({ items: [...missingByItem.values()] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/assemblies/:id', async (req, res) => {
  try {
    const asm = await req.db('mfg_assemblies').where({ id: req.params.id }).first();
    if (!asm) return res.status(404).json({ error: 'Assembly not found' });
    const units = await req.db('mfg_assembly_units').where({ assembly_id: req.params.id }).orderBy('unit_number', 'asc');
    const items = await req.db('mfg_assembly_items').where({ assembly_id: req.params.id });

    // Enrich each consumption row with the vendor that lot came from, for
    // the "Source" column in the Assembly page's expandable history.
    const lotIds = [...new Set(items.map(i => i.consumed_lot_id).filter(Boolean))];
    const lots = lotIds.length ? await req.db('inv_stock_lots').whereIn('id', lotIds) : [];
    const vendorIds = [...new Set(lots.map(l => l.vendor_id).filter(Boolean))];
    const vendors = vendorIds.length ? await req.db('inv_vendors').whereIn('id', vendorIds) : [];
    const lotVendorName = (lotId) => {
      const lot = lots.find(l => l.id === lotId);
      if (!lot) return 'Not tracked';
      if (!lot.vendor_id) return lot.source === 'manual' ? 'Manual adjustment' : 'Unassigned stock';
      return vendors.find(v => v.id === lot.vendor_id)?.name || 'Unknown vendor';
    };
    const itemsEnriched = items.map(i => ({ ...mapAssemblyItem(i), source: lotVendorName(i.consumed_lot_id) }));

    // Per-component summary (Item ID / Name / Qty per Unit / Total Used /
    // Source) — collapses the per-unit rows into one row per component,
    // matching the reference screenshot's "Components Used" table.
    const byComponent = {};
    for (const i of itemsEnriched) {
      const key = i.componentItemId;
      if (!byComponent[key]) byComponent[key] = { componentItemId: key, quantityPerUnit: i.quantity, totalUsed: 0, sources: new Set() };
      byComponent[key].totalUsed += Number(i.quantity);
      byComponent[key].sources.add(i.source);
    }
    const componentsUsed = Object.values(byComponent).map(c => ({
      ...c, source: [...c.sources].join(', '), sources: undefined,
    }));

    // Per-UNIT component traceability — which specific serialized component
    // went into which specific finished unit (e.g. "PACE R Unit #1 used MCB
    // serial cc12345"). Covers every serial_tracked component's row for that
    // unit, whether already linked to a real serial or not — an unlinked row
    // (built before this feature existed, or a piece nobody typed a serial
    // in for at build time) surfaces as one assignable slot per remaining
    // physical piece (row.quantity), so it can be filled in retroactively via
    // PATCH /manufacturing/assembly-items/:id/serial with no difference in
    // outcome from having entered it at build time.
    const serialUnitIds = [...new Set(itemsEnriched.map(i => i.consumedSerialUnitId).filter(Boolean))];
    const serialUnits = serialUnitIds.length ? await req.db('inv_purchase_serial_units').whereIn('id', serialUnitIds) : [];
    const serialUnitById = Object.fromEntries(serialUnits.map(u => [u.id, u]));
    const componentIds = [...new Set(itemsEnriched.map(i => i.componentItemId))];
    const components = componentIds.length ? await req.db('inv_items').whereIn('id', componentIds) : [];
    const componentNameById = Object.fromEntries(components.map(c => [c.id, c.name]));
    const componentSerialTrackedById = Object.fromEntries(components.map(c => [c.id, !!c.serial_tracked]));

    const unitsWithComponents = units.map(u => {
      const componentsUsed = [];
      for (const i of itemsEnriched) {
        if (i.assemblyUnitId !== u.id || !componentSerialTrackedById[i.componentItemId]) continue;
        if (i.consumedSerialUnitId) {
          componentsUsed.push({
            assemblyItemId: i.id, componentItemId: i.componentItemId,
            componentItemName: componentNameById[i.componentItemId] || null,
            serialNumber: serialUnitById[i.consumedSerialUnitId]?.serial_number || null,
          });
        } else {
          for (let k = 0; k < Math.round(i.quantity); k++) {
            componentsUsed.push({
              assemblyItemId: i.id, componentItemId: i.componentItemId,
              componentItemName: componentNameById[i.componentItemId] || null,
              serialNumber: null,
            });
          }
        }
      }
      return { ...mapAssemblyUnit(u), componentsUsed };
    });

    let shortages = null;
    let readyToBuild = null;
    if (asm.status === 'on_hold') {
      const bomLines = await req.db('mfg_bom_lines').where({ bom_id: asm.bom_id });
      const lines = linesForOnHoldAssembly(asm, bomLines);
      ({ shortages } = await buildRequirementsAndShortages(req.db, lines, asm.quantity_built));
      readyToBuild = shortages.length === 0;
    }

    // Linked purchases are shown regardless of status — kept for history once
    // an on-hold assembly is built or reversed, per spec.
    const links = await req.db('mfg_assembly_purchase_links').where({ assembly_id: asm.id });
    const linkedPurchases = (await enrichPurchaseLinks(req.db, links)).map(({ assemblyId, ...rest }) => rest);

    res.json({ ...mapAssembly(asm), units: unitsWithComponents, items: itemsEnriched, componentsUsed, shortages, readyToBuild, linkedPurchases });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /api/:slug/manufacturing/assembly-items/:id/serial — body: { serialNumber }
// Assigns or edits a component serial on an EXISTING mfg_assembly_items row —
// works identically whether that row came from typing a serial in at build
// time (Prompt 26) or is being filled in retroactively now, on a unit built
// before this feature existed. Three cases:
//   1. Row already links a serial unit -> edit that serial in place.
//   2. Row is unlinked with quantity > 1 (an old aggregate row covering
//      several physical pieces at once, never split) -> peel ONE piece off:
//      decrement this row's quantity, create a new quantity=1 row carrying
//      the new serial. Call this once per remaining piece to fully convert
//      the aggregate into individually-serialized rows.
//   3. Row is unlinked with quantity === 1 (already atomic — e.g. built via
//      Prompt 26 with no serial typed in for that specific piece) -> link
//      this same row directly, no split needed.
router.patch('/assembly-items/:id/serial', async (req, res) => {
  try {
    const { serialNumber } = req.body;
    if (!serialNumber) return res.status(400).json({ error: 'serialNumber is required' });

    const row = await req.db('mfg_assembly_items').where({ id: req.params.id }).first();
    if (!row) return res.status(404).json({ error: 'Assembly item not found' });

    const clash1 = await req.db('inv_purchase_serial_units')
      .where({ serial_number: serialNumber }).andWhereNot({ id: row.consumed_serial_unit_id || '' }).first();
    if (clash1) return res.status(400).json({ error: `Serial number "${serialNumber}" is already in use` });
    const clash2 = await req.db('mfg_assembly_units').where({ serial_number: serialNumber }).first();
    if (clash2) return res.status(400).json({ error: `Serial number "${serialNumber}" is already in use` });

    let resultId = row.id;
    await req.db.transaction(async (trx) => {
      if (row.consumed_serial_unit_id) {
        await trx('inv_purchase_serial_units').where({ id: row.consumed_serial_unit_id }).update({ serial_number: serialNumber });
      } else if (Number(row.quantity) > 1) {
        await trx('mfg_assembly_items').where({ id: row.id }).update({ quantity: Number(row.quantity) - 1 });
        const psuId = 'psu_' + Date.now() + Math.random().toString(36).slice(2, 6);
        await trx('inv_purchase_serial_units').insert({
          id: psuId, item_id: row.component_item_id, lot_id: row.consumed_lot_id || null,
          purchase_item_id: null, unit_number: await nextSerialUnitNumber(trx, row.component_item_id),
          serial_number: serialNumber, is_used: true,
        });
        resultId = 'ai_' + row.id + '_split' + Date.now() + Math.random().toString(36).slice(2, 4);
        await trx('mfg_assembly_items').insert({
          id: resultId, assembly_id: row.assembly_id, assembly_unit_id: row.assembly_unit_id,
          component_item_id: row.component_item_id, consumed_lot_id: row.consumed_lot_id,
          quantity: 1, consumed_serial_unit_id: psuId,
        });
      } else {
        const psuId = 'psu_' + Date.now() + Math.random().toString(36).slice(2, 6);
        await trx('inv_purchase_serial_units').insert({
          id: psuId, item_id: row.component_item_id, lot_id: row.consumed_lot_id || null,
          purchase_item_id: null, unit_number: await nextSerialUnitNumber(trx, row.component_item_id),
          serial_number: serialNumber, is_used: true,
        });
        await trx('mfg_assembly_items').where({ id: row.id }).update({ consumed_serial_unit_id: psuId });
      }
    });

    const saved = await req.db('mfg_assembly_items').where({ id: resultId }).first();
    req.io.to(req.company.slug).emit('mfg:assembly_item_updated', mapAssemblyItem(saved));
    res.json(mapAssemblyItem(saved));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// GET /api/:slug/manufacturing/units/:serial — traceability: look up a unit by serial
router.get('/units/:serial', async (req, res) => {
  try {
    const unit = await req.db('mfg_assembly_units').where({ serial_number: req.params.serial }).first();
    if (!unit) return res.status(404).json({ error: 'No unit found with that serial number' });
    const asm = await req.db('mfg_assemblies').where({ id: unit.assembly_id }).first();
    const items = await req.db('mfg_assembly_items').where({ assembly_unit_id: unit.id });
    res.json({ unit: mapAssemblyUnit(unit), assembly: mapAssembly(asm), components: items.map(mapAssemblyItem) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/manufacturing/assemblies
// Body: { bomId, quantityBuilt, name, customerPoNumber, notes,
//          serialNumbers: ['SN001','SN002',...] (optional, one per unit),
//          componentSerials: { [componentItemId]: ['SN-a','SN-b',...] } }
// componentSerials is entered fresh at build time, one entry per PHYSICAL
// PIECE consumed of a serial_tracked component (not per unit) — e.g. a
// component used at quantityPerUnit=2 needs 2 entries per unit built, in
// order (first quantityPerUnit entries -> unit 1, next quantityPerUnit ->
// unit 2, etc.). Optional per component; any component/slot without an
// explicit entry falls back to an older pre-registered available serial
// unit if one exists (see the fallback-queue comment below), or is left
// unlinked otherwise — never blocks the build either way.
// Pre-flight stock check, shared by POST /assemblies (first attempt),
// POST /assemblies/:id/build (re-check before actually building an on-hold
// assembly), and GET /assemblies/:id-style single-assembly reads. Returns
// the richer {componentItemId, componentName, required, available, missing}
// shape the on-hold feature needs, not just an error string.
async function buildRequirementsAndShortages(db, lines, quantityBuilt) {
  const requirements = [];
  const shortages = [];
  for (const line of lines) {
    const item = await db('inv_items').where({ id: line.component_item_id }).first();
    const required = Number(line.quantity_per_unit) * Number(quantityBuilt);
    const available = Number(item?.stock || 0);
    requirements.push({ item, required, quantityPerUnit: Number(line.quantity_per_unit) });
    if (available < required) {
      shortages.push({
        componentItemId: line.component_item_id, componentName: item?.name || line.component_item_id,
        required, available, missing: required - available,
      });
    }
  }
  return { requirements, shortages };
}

// Phase 1 of a build: consume component stock FIFO and work out costs/serial
// bookkeeping. Split from phase 2 (createAssemblyOutputAndUnits) because the
// mfg_assemblies row has to exist (with its real unit_cost/total_cost) BEFORE
// any mfg_assembly_units row can be inserted — SQL Server checks
// FK_mfg_au_asm immediately, not at commit — so the caller inserts/updates
// that row in between these two calls, inside the same transaction.
async function consumeForAssembly(trx, { requirements, quantityBuilt, componentSerials }) {
  let totalComponentCost = 0;
  const distributionByComponent = {}; // item.id -> per-unit [{lotId, quantity}] arrays
  const updatedItemIds = [];

  // Serial-tracked components get their serial entered fresh, right now,
  // per PHYSICAL PIECE (componentSerials from the request) — not
  // pre-registered ahead of time in Inventory, since a component's real
  // serial is different every single time a piece is actually used.
  // explicitSerialsByComponent holds what was typed in for this build;
  // fallbackQueueByComponent is a secondary source — any older
  // pre-registered-but-unused serial units for that item (from before
  // this flow existed, or added manually) — used only for slots this
  // build didn't supply an explicit serial for. Neither source running
  // short ever blocks the build; unfilled slots just have no serial link.
  const explicitSerialsByComponent = {};
  const fallbackQueueByComponent = {};
  const nextUnitNumberByComponent = {};
  for (const { item } of requirements) {
    if (!item.serial_tracked) continue;
    // Not filtered here — a blank/falsy entry mid-array must stay in
    // place (consumed as "no serial for this slot") so later entries
    // don't shift into the wrong physical piece's position.
    explicitSerialsByComponent[item.id] = Array.isArray(componentSerials?.[item.id])
      ? componentSerials[item.id].slice() : [];
    fallbackQueueByComponent[item.id] = await trx('inv_purchase_serial_units')
      .where({ item_id: item.id, is_used: false }).orderBy('unit_number', 'asc');
    const last = await trx('inv_purchase_serial_units').where({ item_id: item.id }).orderBy('unit_number', 'desc').first();
    nextUnitNumberByComponent[item.id] = last ? last.unit_number + 1 : 1;
  }

  // Consume stock FIFO for each component, then work out — from that
  // SAME result, not a re-guessed re-query — exactly which lot(s) each
  // individual unit's share actually came from (see
  // distributeConsumptionAcrossUnits's doc comment for why this replaced
  // the old "just grab the oldest lot" placeholder).
  for (const { item, required, quantityPerUnit } of requirements) {
    const consumed = await consumeStockFIFO(trx, item.id, required);
    for (const c of consumed) {
      totalComponentCost += c.quantityConsumed * c.unitCost;
    }
    distributionByComponent[item.id] = distributeConsumptionAcrossUnits(consumed, quantityPerUnit, Number(quantityBuilt));
    await recomputeItemStock(trx, item.id);
    updatedItemIds.push(item.id);
  }

  const unitCost = Number(quantityBuilt) > 0 ? totalComponentCost / Number(quantityBuilt) : 0;
  return {
    unitCost, totalCost: totalComponentCost, distributionByComponent,
    explicitSerialsByComponent, fallbackQueueByComponent, nextUnitNumberByComponent, updatedItemIds,
  };
}

// Phase 2 of a build: create the finished-product lot, per-unit rows, and
// per-component traceability rows — everything consumeForAssembly's result
// feeds into. Called AFTER the mfg_assemblies row already exists in this
// transaction (see consumeForAssembly's doc comment for why).
async function createAssemblyOutputAndUnits(trx, {
  assemblyId, assemblyNumber, bom, quantityBuilt, unitCost, assemblyDate, requirements, serialNumbers,
  distributionByComponent, explicitSerialsByComponent, fallbackQueueByComponent, nextUnitNumberByComponent,
}) {
  const usedSerialUnitIds = [];

  // Create a stock lot for the finished product. createLot generates
  // its own internal id and returns it — it does not accept/honor a
  // caller-supplied id, so we must capture what it actually returns
  // rather than assume our own guessed id was used (using a guessed,
  // never-inserted id here previously broke the FK on
  // mfg_assembly_units.output_lot_id).
  const outputLotId = await createLot(trx, {
    itemId: bom.product_item_id,
    lotRef: assemblyNumber,
    quantity: quantityBuilt,
    unitCost: unitCost,
    // The assembly's date, as a plain 'YYYY-MM-DD' (no timezone shift).
    receivedDate: assemblyDate || localDateString(),
    source: 'assembly',
    notes: `Built via assembly ${assemblyNumber}`,
  });
  await recomputeItemStock(trx, bom.product_item_id);

  // Create per-unit rows
  for (let i = 1; i <= Number(quantityBuilt); i++) {
    const unitId = 'unit_' + assemblyId + '_' + i;
    const sn = Array.isArray(serialNumbers) && serialNumbers[i - 1]
      ? serialNumbers[i - 1] : null;
    await trx('mfg_assembly_units').insert({
      id: unitId, assembly_id: assemblyId,
      unit_number: i, serial_number: sn,
      output_lot_id: outputLotId, sold: 0,
    });

    // Per-unit component traceability: use this unit's actual share of
    // the FIFO consumption recorded above. For an ordinary component,
    // that's one row per lot it was really drawn from (may be more than
    // one if its share straddled a lot boundary). For a serial_tracked
    // component, that share is instead split into one row PER PHYSICAL
    // PIECE (safe — serial-tracked quantities are always whole units),
    // each piece getting the serial typed in for THIS build
    // (explicitSerialsByComponent) if one was given, else an older
    // pre-registered available unit as a fallback, else left unlinked —
    // never blocks the build either way.
    for (const { item } of requirements) {
      const rowsForThisUnit = distributionByComponent[item.id][i - 1] || [];
      if (item.serial_tracked) {
        // Flatten this unit's lot-quantity rows into one lotId per
        // physical piece — exact, since these quantities are integers.
        const pieceLotIds = rowsForThisUnit.flatMap(({ lotId, quantity }) => Array(Math.round(quantity)).fill(lotId));
        for (const [pieceIdx, fallbackLotId] of pieceLotIds.entries()) {
          const explicitSerial = explicitSerialsByComponent[item.id].shift();
          let serialUnitId = null;
          let consumedLotId = fallbackLotId;
          if (explicitSerial) {
            const psuId = 'psu_' + Date.now() + Math.random().toString(36).slice(2, 6);
            await trx('inv_purchase_serial_units').insert({
              id: psuId, item_id: item.id, lot_id: fallbackLotId || null, purchase_item_id: null,
              unit_number: nextUnitNumberByComponent[item.id]++,
              serial_number: explicitSerial, is_used: true,
            });
            serialUnitId = psuId;
          } else {
            const fallbackUnit = fallbackQueueByComponent[item.id].shift();
            if (fallbackUnit) {
              serialUnitId = fallbackUnit.id;
              consumedLotId = fallbackUnit.lot_id || fallbackLotId;
              usedSerialUnitIds.push(fallbackUnit.id);
            }
          }
          await trx('mfg_assembly_items').insert({
            id: 'ai_' + unitId + '_' + item.id.slice(-6) + '_s' + pieceIdx,
            assembly_id: assemblyId, assembly_unit_id: unitId,
            component_item_id: item.id,
            consumed_lot_id: consumedLotId,
            quantity: 1,
            consumed_serial_unit_id: serialUnitId,
          });
        }
        continue;
      }
      for (const [rowIdx, { lotId, quantity }] of rowsForThisUnit.entries()) {
        await trx('mfg_assembly_items').insert({
          id: 'ai_' + unitId + '_' + item.id.slice(-6) + '_' + rowIdx,
          assembly_id: assemblyId, assembly_unit_id: unitId,
          component_item_id: item.id,
          consumed_lot_id: lotId,
          quantity,
        });
      }
    }
  }

  if (usedSerialUnitIds.length) {
    await trx('inv_purchase_serial_units').whereIn('id', usedSerialUnitIds).update({ is_used: true });
  }
  return { outputLotId };
}

function validateAssemblySerials(req, serialNumbers, componentSerials) {
  // Validate serials don't already exist — checked via a Promise-returning
  // function so callers can `await` it before proceeding.
  return (async () => {
    if (Array.isArray(serialNumbers)) {
      for (const sn of serialNumbers) {
        if (!sn) continue;
        const exists = await req.db('mfg_assembly_units').where({ serial_number: sn }).first();
        if (exists) return `Serial number "${sn}" is already in use`;
      }
    }
    // Validate component-piece serials don't collide with each other or with
    // anything already recorded anywhere in the system.
    if (componentSerials && typeof componentSerials === 'object') {
      const allProvided = Object.values(componentSerials).flat().filter(Boolean);
      const seen = new Set();
      for (const sn of allProvided) {
        if (seen.has(sn)) return `Serial number "${sn}" is used more than once in this build`;
        seen.add(sn);
        const clash1 = await req.db('inv_purchase_serial_units').where({ serial_number: sn }).first();
        if (clash1) return `Serial number "${sn}" is already in use`;
        const clash2 = await req.db('mfg_assembly_units').where({ serial_number: sn }).first();
        if (clash2) return `Serial number "${sn}" is already in use`;
      }
    }
    return null;
  })();
}

function nextAssemblyNumber(lastAsm) {
  let nextNum = 1;
  if (lastAsm && lastAsm.assembly_number) {
    const match = lastAsm.assembly_number.match(/(\d+)$/);
    if (match) nextNum = parseInt(match[1], 10) + 1;
  }
  return 'ASM-' + String(nextNum).padStart(4, '0');
}

// POST /api/:slug/manufacturing/assemblies
// Body gains: allowOnHold?: boolean — when true AND stock is short, saves
// the assembly as status 'on_hold' (no stock touched at all) instead of
// rejecting with a 400. Response always includes `shortages` (empty array
// when stock was sufficient).
// Body also gains: componentOverrides?: [{ componentItemId, quantityPerUnit }]
// — lets THIS ONE build use a different component list than its BOM's own
// lines (added, removed, or requantified just for this batch) without
// touching the BOM itself. Omit/leave out to build with the BOM's lines
// exactly as before this feature existed. When given, it must be a
// non-empty array — every line in it replaces the BOM's lines entirely,
// it does not merge with them.
router.post('/assemblies', async (req, res) => {
  try {
    const { bomId, quantityBuilt, name, customerPoNumber, notes, serialNumbers, componentSerials, allowOnHold, componentOverrides } = req.body;
    if (!bomId || !quantityBuilt || Number(quantityBuilt) <= 0) {
      return res.status(400).json({ error: 'bomId and a positive quantityBuilt are required' });
    }
    const parsedDate = parseAssemblyDate(req.body.assemblyDate);
    if (parsedDate.error) return res.status(400).json({ error: parsedDate.error });
    const assemblyDate = parsedDate.date || localDateString();
    const dateColumn = (await hasAssemblyDateColumn(req)) ? { assembly_date: assemblyDate } : {};
    const createdBy = await requestUserId(req);
    const bom = await req.db('mfg_boms').where({ id: bomId }).first();
    if (!bom) return res.status(400).json({ error: 'BOM not found' });

    const hasOverrides = Array.isArray(componentOverrides) && componentOverrides.length > 0;
    let lines;
    if (hasOverrides) {
      const resolved = await resolveComponentOverrides(req.db, componentOverrides);
      if (resolved.error) return res.status(400).json({ error: resolved.error });
      lines = resolved.lines;
    } else {
      lines = await req.db('mfg_bom_lines').where({ bom_id: bomId });
    }
    if (!lines.length) return res.status(400).json({ error: 'This BOM has no component lines' });

    const serialError = await validateAssemblySerials(req, serialNumbers, componentSerials);
    if (serialError) return res.status(400).json({ error: serialError });

    const { requirements, shortages } = await buildRequirementsAndShortages(req.db, lines, quantityBuilt);

    const lastAsm = await req.db('mfg_assemblies').orderBy('created_at', 'desc').first();
    const assemblyNumber = nextAssemblyNumber(lastAsm);
    const assemblyId = 'asm_' + Date.now();

    if (shortages.length) {
      if (!allowOnHold) {
        const shortfallText = shortages.map(s => `${s.componentName}: need ${s.required}, have ${s.available}`).join('; ');
        return res.status(400).json({ error: 'Not enough stock: ' + shortfallText, shortages });
      }
      // On hold: save exactly what was requested, touch nothing else —
      // no stock, no lots, no serial units, no cost. Replayed later by
      // POST /assemblies/:id/build from pending_details.
      await req.db('mfg_assemblies').insert({
        id: assemblyId, assembly_number: assemblyNumber,
        name: name || bom.name, bom_id: bomId,
        product_item_id: bom.product_item_id,
        quantity_built: quantityBuilt,
        unit_cost: null, total_cost: null,
        customer_po_number: customerPoNumber || null,
        status: 'on_hold', notes: notes || null,
        pending_details: JSON.stringify({
          serialNumbers: serialNumbers || [], componentSerials: componentSerials || {},
          componentOverrides: hasOverrides ? componentOverrides : [],
        }),
        ...dateColumn,
        created_by: createdBy,
      });
      const savedAssembly = await req.db('mfg_assemblies').where({ id: assemblyId }).first();
      req.io.to(req.company.slug).emit('mfg:assembly_created', mapAssembly(savedAssembly));
      return res.json({ ...mapAssembly(savedAssembly), units: [], shortages });
    }

    const updatedItemIds = [];
    await req.db.transaction(async (trx) => {
      const consumeResult = await consumeForAssembly(trx, { requirements, quantityBuilt, componentSerials });
      updatedItemIds.push(...consumeResult.updatedItemIds, bom.product_item_id);

      await trx('mfg_assemblies').insert({
        id: assemblyId, assembly_number: assemblyNumber,
        name: name || bom.name, bom_id: bomId,
        product_item_id: bom.product_item_id,
        quantity_built: quantityBuilt,
        unit_cost: consumeResult.unitCost, total_cost: consumeResult.totalCost,
        customer_po_number: customerPoNumber || null,
        status: 'completed', notes: notes || null,
        ...dateColumn,
        created_by: createdBy,
      });

      await createAssemblyOutputAndUnits(trx, {
        assemblyId, assemblyNumber, bom, quantityBuilt, unitCost: consumeResult.unitCost, assemblyDate,
        requirements, serialNumbers, distributionByComponent: consumeResult.distributionByComponent,
        explicitSerialsByComponent: consumeResult.explicitSerialsByComponent,
        fallbackQueueByComponent: consumeResult.fallbackQueueByComponent,
        nextUnitNumberByComponent: consumeResult.nextUnitNumberByComponent,
      });
    });

    // Broadcast updated stock
    for (const itemId of [...new Set(updatedItemIds)]) {
      const savedItem = await req.db('inv_items').where({ id: itemId }).first();
      req.io.to(req.company.slug).emit('inv:item_updated', {
        id: savedItem.id, stock: Number(savedItem.stock), name: savedItem.name,
      });
    }

    const savedAssembly = await req.db('mfg_assemblies').where({ id: assemblyId }).first();
    const savedUnits = await req.db('mfg_assembly_units').where({ assembly_id: assemblyId }).orderBy('unit_number', 'asc');
    req.io.to(req.company.slug).emit('mfg:assembly_created', mapAssembly(savedAssembly));
    res.json({ ...mapAssembly(savedAssembly), units: savedUnits.map(mapAssemblyUnit), shortages: [] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/manufacturing/assemblies/:id/build — build an on-hold
// assembly once stock has arrived. Re-checks stock first (it may still be
// short); if sufficient, runs the EXACT same consume/output logic
// POST /assemblies uses, inside one transaction, and marks it 'completed'.
router.post('/assemblies/:id/build', async (req, res) => {
  try {
    const asm = await req.db('mfg_assemblies').where({ id: req.params.id }).first();
    if (!asm) return res.status(404).json({ error: 'Assembly not found' });
    if (asm.status === 'completed') return res.status(400).json({ error: 'This assembly has already been built.' });
    if (asm.status === 'reversed') return res.status(400).json({ error: 'This assembly was reversed and cannot be built.' });

    // The build date: body.assemblyDate if given, else today.
    const parsedDate = parseAssemblyDate(req.body?.assemblyDate);
    if (parsedDate.error) return res.status(400).json({ error: parsedDate.error });
    const assemblyDate = parsedDate.date || localDateString();
    const dateColumn = (await hasAssemblyDateColumn(req)) ? { assembly_date: assemblyDate } : {};

    const bom = await req.db('mfg_boms').where({ id: asm.bom_id }).first();
    if (!bom) return res.status(400).json({ error: 'This assembly\'s BOM no longer exists — it cannot be built.' });

    // Use the exact component list this build was CREATED with (the BOM's
    // lines, or this assembly's own edited list — see POST /assemblies'
    // componentOverrides) rather than the BOM's CURRENT lines, which may
    // have changed since this assembly was put on hold.
    const bomLines = await req.db('mfg_bom_lines').where({ bom_id: asm.bom_id });
    const lines = linesForOnHoldAssembly(asm, bomLines);
    const { requirements, shortages } = await buildRequirementsAndShortages(req.db, lines, asm.quantity_built);
    if (shortages.length) {
      const shortfallText = shortages.map(s => `${s.componentName}: need ${s.required}, have ${s.available}`).join('; ');
      return res.status(400).json({ error: 'Not enough stock: ' + shortfallText, shortages });
    }

    const pending = parsePendingDetails(asm.pending_details) || { serialNumbers: [], componentSerials: {} };
    const serialError = await validateAssemblySerials(req, pending.serialNumbers, pending.componentSerials);
    if (serialError) return res.status(400).json({ error: serialError });

    const updatedItemIds = [];
    await req.db.transaction(async (trx) => {
      const consumeResult = await consumeForAssembly(trx, {
        requirements, quantityBuilt: asm.quantity_built, componentSerials: pending.componentSerials,
      });
      updatedItemIds.push(...consumeResult.updatedItemIds, bom.product_item_id);

      await trx('mfg_assemblies').where({ id: asm.id }).update({
        status: 'completed', built_at: new Date(), updated_at: new Date(),
        unit_cost: consumeResult.unitCost, total_cost: consumeResult.totalCost,
        ...dateColumn,
      });

      await createAssemblyOutputAndUnits(trx, {
        assemblyId: asm.id, assemblyNumber: asm.assembly_number, bom, quantityBuilt: asm.quantity_built,
        unitCost: consumeResult.unitCost, assemblyDate, requirements, serialNumbers: pending.serialNumbers,
        distributionByComponent: consumeResult.distributionByComponent,
        explicitSerialsByComponent: consumeResult.explicitSerialsByComponent,
        fallbackQueueByComponent: consumeResult.fallbackQueueByComponent,
        nextUnitNumberByComponent: consumeResult.nextUnitNumberByComponent,
      });
    });

    for (const itemId of [...new Set(updatedItemIds)]) {
      const savedItem = await req.db('inv_items').where({ id: itemId }).first();
      req.io.to(req.company.slug).emit('inv:item_updated', {
        id: savedItem.id, stock: Number(savedItem.stock), name: savedItem.name,
      });
    }

    const savedAssembly = await req.db('mfg_assemblies').where({ id: asm.id }).first();
    const savedUnits = await req.db('mfg_assembly_units').where({ assembly_id: asm.id }).orderBy('unit_number', 'asc');
    req.io.to(req.company.slug).emit('mfg:assembly_updated', mapAssembly(savedAssembly));
    res.json({ ...mapAssembly(savedAssembly), units: savedUnits.map(mapAssemblyUnit) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/:slug/manufacturing/assemblies/:id — only ever valid for an
// on-hold assembly: nothing to reverse (no stock was touched), so this is a
// plain delete, not the stock-restoring /reverse flow.
router.delete('/assemblies/:id', async (req, res) => {
  try {
    const asm = await req.db('mfg_assemblies').where({ id: req.params.id }).first();
    if (!asm) return res.status(404).json({ error: 'Assembly not found' });
    if (asm.status !== 'on_hold') {
      return res.status(400).json({ error: 'Only an on-hold assembly can be deleted this way — build it, or reverse it, instead.' });
    }
    await req.db('mfg_assemblies').where({ id: req.params.id }).delete();
    req.io.to(req.company.slug).emit('mfg:assembly_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// POST /api/:slug/manufacturing/assemblies/:id/purchase-links — link an
// EXISTING purchase order to an on-hold assembly (tracking only — see
// enrichPurchaseLinks above; this never affects readyToBuild, which always
// depends on actual current stock). Body: { purchaseId, componentItemId?,
// quantity? }.
router.post('/assemblies/:id/purchase-links', async (req, res) => {
  try {
    const asm = await req.db('mfg_assemblies').where({ id: req.params.id }).first();
    if (!asm) return res.status(404).json({ error: 'Assembly not found' });
    if (asm.status !== 'on_hold') {
      return res.status(400).json({ error: 'Only an on-hold assembly can be linked to a purchase.' });
    }

    const { purchaseId, componentItemId, quantity } = req.body;
    if (!purchaseId) return res.status(400).json({ error: 'purchaseId is required' });
    const purchase = await req.db('inv_purchases').where({ id: purchaseId }).first();
    if (!purchase) return res.status(400).json({ error: 'Purchase not found' });

    if (componentItemId) {
      const line = await req.db('inv_purchase_items').where({ purchase_id: purchaseId, item_id: componentItemId }).first();
      if (!line) return res.status(400).json({ error: "componentItemId is not one of this purchase's line items." });
    }

    const id = 'mapl_' + Date.now() + Math.random().toString(36).slice(2, 6);
    await req.db('mfg_assembly_purchase_links').insert({
      id, assembly_id: asm.id, purchase_id: purchaseId,
      component_item_id: componentItemId || null,
      quantity: quantity != null ? Number(quantity) : null,
      created_by: req.user?.userId || null,
    });

    const savedAssembly = await req.db('mfg_assemblies').where({ id: asm.id }).first();
    const links = await req.db('mfg_assembly_purchase_links').where({ assembly_id: asm.id });
    const linkedPurchases = (await enrichPurchaseLinks(req.db, links)).map(({ assemblyId, ...rest }) => rest);

    req.io.to(req.company.slug).emit('mfg:assembly_updated', mapAssembly(savedAssembly));
    req.io.to(req.company.slug).emit('inv:purchase_updated', mapPurchaseForSocket(purchase));
    res.json({ ...mapAssembly(savedAssembly), linkedPurchases });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// DELETE /api/:slug/manufacturing/assemblies/:id/purchase-links/:linkId —
// unlink. Not restricted to on_hold: a link is history once an assembly is
// built or reversed, and removing a wrong/stale link afterward is still
// legitimate housekeeping.
router.delete('/assemblies/:id/purchase-links/:linkId', async (req, res) => {
  try {
    const asm = await req.db('mfg_assemblies').where({ id: req.params.id }).first();
    if (!asm) return res.status(404).json({ error: 'Assembly not found' });
    const link = await req.db('mfg_assembly_purchase_links').where({ id: req.params.linkId, assembly_id: req.params.id }).first();
    if (!link) return res.status(404).json({ error: 'Link not found' });

    await req.db('mfg_assembly_purchase_links').where({ id: req.params.linkId }).delete();

    const savedAssembly = await req.db('mfg_assemblies').where({ id: asm.id }).first();
    const links = await req.db('mfg_assembly_purchase_links').where({ assembly_id: asm.id });
    const linkedPurchases = (await enrichPurchaseLinks(req.db, links)).map(({ assemblyId, ...rest }) => rest);

    req.io.to(req.company.slug).emit('mfg:assembly_updated', mapAssembly(savedAssembly));
    const purchase = await req.db('inv_purchases').where({ id: link.purchase_id }).first();
    if (purchase) req.io.to(req.company.slug).emit('inv:purchase_updated', mapPurchaseForSocket(purchase));
    res.json({ ...mapAssembly(savedAssembly), linkedPurchases });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// GET /api/:slug/manufacturing/assemblies/shortages — every missing
// component across every on-hold assembly, grouped by item with a total
// missing quantity (the max across assemblies needing it, not a naive sum —
// see inline comment below for why). Reuses the same batched stock lookup
// GET /assemblies itself uses.
// POST /api/:slug/manufacturing/assemblies/:id/reverse
// PATCH /api/:slug/manufacturing/assemblies/:id
// Body: { name?, notes?, customerPoNumber?, quantityBuilt? }
// Editing quantityBuilt adjusts real stock: increasing consumes additional
// component stock and adds new units (same validation as a fresh build);
// decreasing returns component stock and removes the highest-numbered units
// (refusing if any of those units were already sold).
router.patch('/assemblies/:id', async (req, res) => {
  try {
    const asm = await req.db('mfg_assemblies').where({ id: req.params.id }).first();
    if (!asm) return res.status(404).json({ error: 'Assembly not found' });
    if (asm.status === 'reversed') return res.status(400).json({ error: 'This assembly was reversed and cannot be edited.' });
    const { name, notes, customerPoNumber, quantityBuilt } = req.body;

    // assemblyDate is optional on edit: when given it is validated and saved,
    // and (for a built assembly) its finished-good stock lots get the same date.
    // When left out, the date is unchanged.
    let newAssemblyDate = null;
    if (req.body.assemblyDate !== undefined) {
      const parsedDate = parseAssemblyDate(req.body.assemblyDate);
      if (parsedDate.error) return res.status(400).json({ error: parsedDate.error });
      if (!parsedDate.date) return res.status(400).json({ error: 'Assembly date cannot be empty.' });
      newAssemblyDate = parsedDate.date;
    }
    const dateColumnExists = await hasAssemblyDateColumn(req);
    // Date for any new finished-good lot this edit creates.
    const lotDate = newAssemblyDate || toDateOnly(asm.assembly_date) || toDateOnly(asm.created_at) || localDateString();

    const simpleUpdates = { updated_at: new Date() };
    if (name !== undefined) simpleUpdates.name = name;
    if (notes !== undefined) simpleUpdates.notes = notes;
    if (customerPoNumber !== undefined) simpleUpdates.customer_po_number = customerPoNumber;
    if (newAssemblyDate && dateColumnExists) simpleUpdates.assembly_date = newAssemblyDate;

    // An on-hold assembly hasn't consumed any stock yet — changing its
    // planned quantity is a plain field edit, never the stock-adjustment
    // dance below (which assumes real units/lots already exist).
    if (asm.status === 'on_hold') {
      if (quantityBuilt !== undefined) {
        const newQty = Number(quantityBuilt);
        if (!newQty || newQty <= 0) return res.status(400).json({ error: 'quantityBuilt must be positive' });
        simpleUpdates.quantity_built = newQty;
      }
      await req.db('mfg_assemblies').where({ id: req.params.id }).update(simpleUpdates);
      const savedOnHold = await req.db('mfg_assemblies').where({ id: req.params.id }).first();
      req.io.to(req.company.slug).emit('mfg:assembly_updated', mapAssembly(savedOnHold));
      return res.json(mapAssembly(savedOnHold));
    }

    if (quantityBuilt !== undefined && Number(quantityBuilt) !== Number(asm.quantity_built)) {
      const newQty = Number(quantityBuilt);
      if (!newQty || newQty <= 0) return res.status(400).json({ error: 'quantityBuilt must be positive' });
      const delta = newQty - Number(asm.quantity_built);
      const bom = await req.db('mfg_boms').where({ id: asm.bom_id }).first();
      const lines = await req.db('mfg_bom_lines').where({ bom_id: asm.bom_id });

      await req.db.transaction(async (trx) => {
        if (delta > 0) {
          // Consume more stock for the additional units, same pre-flight
          // check pattern as a fresh build.
          const shortfalls = [];
          const requirements = [];
          for (const line of lines) {
            const item = await trx('inv_items').where({ id: line.component_item_id }).first();
            const required = Number(line.quantity_per_unit) * delta;
            const available = Number(item?.stock || 0);
            requirements.push({ item, required, quantityPerUnit: Number(line.quantity_per_unit) });
            if (available < required) shortfalls.push(`${item?.name || line.component_item_id}: need ${required}, have ${available}`);
          }
          if (shortfalls.length) throw new Error('Not enough stock to increase quantity: ' + shortfalls.join('; '));

          let addedComponentCost = 0;
          const distributionByComponent = {}; // item.id -> per-unit [{lotId, quantity}] arrays, indexed 0..delta-1
          for (const { item, required, quantityPerUnit } of requirements) {
            const consumed = await consumeStockFIFO(trx, item.id, required);
            for (const c of consumed) addedComponentCost += c.quantityConsumed * c.unitCost;
            distributionByComponent[item.id] = distributeConsumptionAcrossUnits(consumed, quantityPerUnit, delta);
            await recomputeItemStock(trx, item.id);
          }
          const addedOutputLotId = await createLot(trx, {
            itemId: asm.product_item_id, lotRef: asm.assembly_number + '-adj',
            quantity: delta, unitCost: addedComponentCost / delta,
            receivedDate: lotDate,
            source: 'assembly', notes: `Quantity increase on assembly ${asm.assembly_number}`,
          });
          await recomputeItemStock(trx, asm.product_item_id);

          const existingUnits = await trx('mfg_assembly_units').where({ assembly_id: req.params.id });
          let nextUnitNum = existingUnits.length + 1;
          for (let i = 0; i < delta; i++) {
            const unitId = 'unit_' + req.params.id + '_' + nextUnitNum;
            await trx('mfg_assembly_units').insert({ id: unitId, assembly_id: req.params.id, unit_number: nextUnitNum, output_lot_id: addedOutputLotId, sold: 0 });
            // Same real-distribution fix as POST /assemblies — one row per
            // lot this unit's share actually came from, not a re-guessed
            // "oldest lot" (which also never checked quantity_remaining > 0).
            for (const { item } of requirements) {
              const rowsForThisUnit = distributionByComponent[item.id][i] || [];
              for (const [rowIdx, { lotId, quantity }] of rowsForThisUnit.entries()) {
                await trx('mfg_assembly_items').insert({
                  id: 'ai_' + unitId + '_' + item.id.slice(-6) + '_' + rowIdx,
                  assembly_id: req.params.id, assembly_unit_id: unitId,
                  component_item_id: item.id, consumed_lot_id: lotId, quantity,
                });
              }
            }
            nextUnitNum++;
          }
          const newTotalCost = Number(asm.total_cost || 0) + addedComponentCost;
          simpleUpdates.quantity_built = newQty;
          simpleUpdates.total_cost = newTotalCost;
          simpleUpdates.unit_cost = newTotalCost / newQty;
        } else {
          // Decreasing: remove the highest-numbered units and return their
          // component stock, refusing if any of those units were sold.
          const removeCount = Math.abs(delta);
          const unitsToRemove = await trx('mfg_assembly_units')
            .where({ assembly_id: req.params.id }).orderBy('unit_number', 'desc').limit(removeCount);
          if (unitsToRemove.some(u => u.sold)) {
            throw new Error('Cannot reduce quantity: one or more of the units that would be removed have already been sold');
          }
          const unitIds = unitsToRemove.map(u => u.id);
          const itemsToRestore = await trx('mfg_assembly_items').whereIn('assembly_unit_id', unitIds);
          const restoreByLot = {};
          for (const ai of itemsToRestore) restoreByLot[ai.consumed_lot_id] = (restoreByLot[ai.consumed_lot_id] || 0) + Number(ai.quantity);
          for (const [lotId, qty] of Object.entries(restoreByLot)) {
            await trx('inv_stock_lots').where({ id: lotId }).increment('quantity_remaining', qty);
          }
          const componentItemIds = [...new Set(itemsToRestore.map(i => i.component_item_id))];
          for (const itemId of componentItemIds) await recomputeItemStock(trx, itemId);

          await trx('mfg_assembly_items').whereIn('assembly_unit_id', unitIds).delete();
          await trx('mfg_assembly_units').whereIn('id', unitIds).delete();

          // Shrink the finished-product output lot by the removed quantity.
          const outputLotId = unitsToRemove[0]?.output_lot_id;
          if (outputLotId) await trx('inv_stock_lots').where({ id: outputLotId }).decrement('quantity_remaining', removeCount);
          await recomputeItemStock(trx, asm.product_item_id);

          const removedCost = Number(asm.unit_cost || 0) * removeCount;
          const newTotalCost = Math.max(0, Number(asm.total_cost || 0) - removedCost);
          simpleUpdates.quantity_built = newQty;
          simpleUpdates.total_cost = newTotalCost;
          simpleUpdates.unit_cost = newQty > 0 ? newTotalCost / newQty : 0;
        }
      });
    }

    await req.db.transaction(async (trx) => {
      await trx('mfg_assemblies').where({ id: req.params.id }).update(simpleUpdates);
      // Keep this assembly's finished-good stock lots on the same date.
      if (newAssemblyDate) {
        const unitLots = await trx('mfg_assembly_units').where({ assembly_id: req.params.id }).select('output_lot_id');
        const lotIds = [...new Set(unitLots.map((u) => u.output_lot_id).filter(Boolean))];
        if (lotIds.length) await trx('inv_stock_lots').whereIn('id', lotIds).update({ received_date: newAssemblyDate });
      }
    });
    const saved = await req.db('mfg_assemblies').where({ id: req.params.id }).first();
    req.io.to(req.company.slug).emit('mfg:assembly_updated', mapAssembly(saved));
    res.json(mapAssembly(saved));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// PATCH /api/:slug/manufacturing/units/:unitId
// Body: { serialNumber } — assign/update a unit's serial number, used by the
// Traceability page (serials no longer have to be entered at build time).
router.patch('/units/:unitId', async (req, res) => {
  try {
    const unit = await req.db('mfg_assembly_units').where({ id: req.params.unitId }).first();
    if (!unit) return res.status(404).json({ error: 'Unit not found' });
    const { serialNumber } = req.body;
    if (serialNumber) {
      const clash = await req.db('mfg_assembly_units').where({ serial_number: serialNumber }).andWhereNot({ id: req.params.unitId }).first();
      if (clash) return res.status(400).json({ error: `Serial number "${serialNumber}" is already in use` });
    }
    await req.db('mfg_assembly_units').where({ id: req.params.unitId }).update({ serial_number: serialNumber || null });
    const saved = await req.db('mfg_assembly_units').where({ id: req.params.unitId }).first();
    req.io.to(req.company.slug).emit('mfg:unit_updated', mapAssemblyUnit(saved));
    res.json(mapAssemblyUnit(saved));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.post('/assemblies/:id/reverse', async (req, res) => {
  try {
    const asm = await req.db('mfg_assemblies').where({ id: req.params.id }).first();
    if (!asm) return res.status(404).json({ error: 'Assembly not found' });
    if (asm.status === 'on_hold') {
      return res.status(400).json({ error: 'An on-hold assembly has no stock effects to reverse — delete it instead.' });
    }
    if (asm.status === 'reversed') {
      // Could be a genuinely-already-reversed assembly (nothing left to do —
      // treat repeat calls as a harmless success), or it could be stuck from
      // an earlier attempt that set status='reversed' but died partway
      // through before actually deleting the units/items (the bug that
      // caused "already reversed" to show up on a row that was still
      // sitting in the list with real leftover data). Finish the cleanup in
      // that case instead of just erroring out again.
      const leftoverUnits = await req.db('mfg_assembly_units').where({ assembly_id: req.params.id });
      if (!leftoverUnits.length) {
        return res.json(mapAssembly(asm));
      }
      if (leftoverUnits.some(u => u.sold)) {
        return res.status(400).json({ error: 'Cannot finish reversing: one or more units from this assembly have been sold. Contact support — this assembly is in an inconsistent state.' });
      }
      // fall through to the normal reverse logic below to finish the cleanup
    } else {
      // Check no units have been sold
      const soldUnit = await req.db('mfg_assembly_units').where({ assembly_id: req.params.id, sold: 1 }).first();
      if (soldUnit) return res.status(400).json({ error: 'Cannot reverse: one or more units from this assembly have been sold' });
    }

    await req.db.transaction(async (trx) => {
      const units = await trx('mfg_assembly_units').where({ assembly_id: req.params.id });
      const items = await trx('mfg_assembly_items').where({ assembly_id: req.params.id });

      // mfg_assembly_units.output_lot_id references inv_stock_lots
      // (FK_mfg_au_lot) — the lot can't be deleted while a unit row still
      // points at it. Clear that reference first, then delete the units and
      // their per-component consumption rows, THEN the lots. Deleting the
      // lot before clearing/removing the referencing unit (the previous
      // order) hit the FK immediately. `units` and `items` were captured
      // above before any deletes, so the restore-stock step below still has
      // everything it needs even after these rows are gone.
      await trx('mfg_assembly_units').where({ assembly_id: req.params.id }).update({ output_lot_id: null });
      await trx('mfg_assembly_items').where({ assembly_id: req.params.id }).delete();
      await trx('mfg_assembly_units').where({ assembly_id: req.params.id }).delete();

      // Remove the finished-product lot(s) now that nothing references them
      const outputLotIds = [...new Set(units.map(u => u.output_lot_id).filter(Boolean))];
      if (outputLotIds.length) await trx('inv_stock_lots').whereIn('id', outputLotIds).delete();
      await recomputeItemStock(trx, asm.product_item_id);

      // Restore component stock by re-creating lots from the assembly_items
      // traceability captured before it was deleted.
      const restoreByLot = {};
      for (const ai of items) {
        restoreByLot[ai.consumed_lot_id] = (restoreByLot[ai.consumed_lot_id] || 0) + Number(ai.quantity);
      }
      for (const [lotId, qty] of Object.entries(restoreByLot)) {
        await trx('inv_stock_lots').where({ id: lotId }).increment('quantity_remaining', qty);
      }

      // Get unique component item ids
      const componentItemIds = [...new Set(items.map(i => i.component_item_id))];
      for (const itemId of componentItemIds) {
        await recomputeItemStock(trx, itemId);
      }

      await trx('mfg_assemblies').where({ id: req.params.id }).update({ status: 'reversed', updated_at: new Date() });
    });

    const saved = await req.db('mfg_assemblies').where({ id: req.params.id }).first();
    req.io.to(req.company.slug).emit('mfg:assembly_reversed', mapAssembly(saved));
    res.json(mapAssembly(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;