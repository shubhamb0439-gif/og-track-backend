const express = require('express');
const router = express.Router();
const { recomputeItemStock, consumeStockFIFO, createLot, lastLotCosts } = require('../utils/stockLots');
const { getHistoricalRate, getLatestRate, BASE_CURRENCY } = require('../utils/currencyConvert');
const { mapAssembly, parsePendingDetails } = require('../utils/mfgAssemblyMap');
const { findDuplicatePairs, findSimilarItems } = require('../utils/itemDuplicates');
const { verifyToken } = require('../utils/auth');

// Duplicate-item suggestions are cached per company for a few minutes (see
// GET /items/duplicate-suggestions). Any successful change made through this
// router (items, purchases, imports, ...) clears that company's cache so the
// next request recomputes from fresh data.
const DUPLICATE_CACHE_MS = 5 * 60 * 1000;
const duplicateCache = new Map(); // company slug -> { at, pairs }
router.use((req, res, next) => {
  if (req.method !== 'GET' && !req.path.startsWith('/items/duplicate-suggestions')) {
    res.on('finish', () => { if (res.statusCode < 400) duplicateCache.delete(req.company?.slug); });
  }
  next();
});

// ── Row mappers ────────────────────────────────────────────────────────────────
const mapVendor = (r) => r && ({
  id: r.id, vendorCode: r.vendor_code, name: r.name, legalName: r.legal_name,
  vendorGroup: r.vendor_group, contactName: r.contact_name,
  email: r.email, phone: r.phone, address: r.address, currency: r.currency,
  ratingPrice: r.rating_price != null ? Number(r.rating_price) : null,
  ratingQuality: r.rating_quality != null ? Number(r.rating_quality) : null,
  ratingLeadTime: r.rating_lead_time != null ? Number(r.rating_lead_time) : null,
  ratingAverage: [r.rating_price, r.rating_quality, r.rating_lead_time]
    .filter(v => v != null).length
    ? [r.rating_price, r.rating_quality, r.rating_lead_time]
        .filter(v => v != null)
        .reduce((a, b) => a + Number(b), 0) /
      [r.rating_price, r.rating_quality, r.rating_lead_time].filter(v => v != null).length
    : null,
  notes: r.notes, createdAt: r.created_at, updatedAt: r.updated_at,
});

function stockAlert(item) {
  const stock = Number(item.stock || 0);
  const min = Number(item.stock_min || 0);
  const reorder = Number(item.stock_reorder || 0);
  if (min > 0 && stock < min) return 'critical';
  if (reorder > 0 && stock <= reorder) return 'reorder';
  return null;
}

// ── Sold / used figures, calculated from the records ────────────────────────
// (inv_items.stock_sold is no longer read or written: it was a running
// counter that only moved on sales, missed Outward and customer returns, and
// could drift for good after any mistake.)
//   sold             = finished units sold through sales (sale_items.quantity
//                      on the sold item)
//                    + Outward sent to a customer (inv_stock_issues with a customer)
//                    − Inward returned by a customer (inv_stock_returns with a customer)
//                      never below 0. Outward with no customer (internal use /
//                      scrap) and Inward from a vendor don't count.
//   usedInAssemblies = quantity consumed as a component by COMPLETED
//                      assemblies (on-hold ones consume nothing; reversed ones
//                      are excluded).
// Grouped sums: a fixed handful of queries however many items are asked for.
const EMPTY_USAGE = Object.freeze({ soldViaSales: 0, soldViaOutward: 0, returnedByCustomers: 0, usedInAssemblies: 0, sold: 0 });
const usageSchemaByCompany = new Map();
async function usageSchema(req) {
  const key = req.company?.slug;
  if (usageSchemaByCompany.has(key)) return usageSchemaByCompany.get(key);
  const s = {
    issueCustomer: await req.db.schema.hasColumn('inv_stock_issues', 'customer_id'),
    returns: await req.db.schema.hasTable('inv_stock_returns'),
  };
  if (s.issueCustomer && s.returns) usageSchemaByCompany.set(key, s); // cache once both patches are in
  return s;
}
// Map(itemId -> usage) for the given item ids, or for every item when null.
async function loadItemUsage(req, itemIds = null) {
  const schema = await usageSchema(req);
  const usage = new Map();
  const of = (id) => {
    if (!usage.has(id)) usage.set(id, { soldViaSales: 0, soldViaOutward: 0, returnedByCustomers: 0, usedInAssemblies: 0 });
    return usage.get(id);
  };
  const ids = itemIds ? [...new Set(itemIds.filter(Boolean))] : null;
  if (ids && !ids.length) return usage;
  const chunks = ids ? Array.from({ length: Math.ceil(ids.length / 1000) }, (_, i) => ids.slice(i * 1000, (i + 1) * 1000)) : [null];
  for (const chunk of chunks) {
    const scoped = (q, col) => (chunk ? q.whereIn(col, chunk) : q);
    for (const r of await scoped(req.db('sale_items').select('item_id').sum({ q: 'quantity' }).groupBy('item_id'), 'item_id')) {
      of(r.item_id).soldViaSales += Number(r.q || 0);
    }
    if (schema.issueCustomer) {
      for (const r of await scoped(req.db('inv_stock_issues').whereNotNull('customer_id').select('item_id').sum({ q: 'quantity' }).groupBy('item_id'), 'item_id')) {
        of(r.item_id).soldViaOutward += Number(r.q || 0);
      }
    }
    if (schema.returns) {
      for (const r of await scoped(req.db('inv_stock_returns').whereNotNull('customer_id').select('item_id').sum({ q: 'quantity' }).groupBy('item_id'), 'item_id')) {
        of(r.item_id).returnedByCustomers += Number(r.q || 0);
      }
    }
    const used = req.db('mfg_assembly_items as ai').join('mfg_assemblies as a', 'a.id', 'ai.assembly_id')
      .where('a.status', 'completed').select('ai.component_item_id as item_id').sum({ q: 'ai.quantity' }).groupBy('ai.component_item_id');
    for (const r of await scoped(used, 'ai.component_item_id')) of(r.item_id).usedInAssemblies += Number(r.q || 0);
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  for (const u of usage.values()) {
    u.soldViaSales = r2(u.soldViaSales); u.soldViaOutward = r2(u.soldViaOutward);
    u.returnedByCustomers = r2(u.returnedByCustomers); u.usedInAssemblies = r2(u.usedInAssemblies);
    u.sold = Math.max(0, r2(u.soldViaSales + u.soldViaOutward - u.returnedByCustomers));
  }
  return usage;
}
// Out-of-stock items saved before the "last lot's cost" rule (see
// recomputeItemStock) still have an empty avg_cost — fill it in from their
// last lot so the price shows now, without a data fix-up. Returns new row
// objects; rows that already have a cost are returned as they are.
async function withLastLotCost(db, rows) {
  const missing = rows.filter((r) => r && r.avg_cost == null).map((r) => r.id);
  if (!missing.length) return rows;
  const last = await lastLotCosts(db, missing);
  return rows.map((r) => (r && r.avg_cost == null && last.has(r.id) ? { ...r, avg_cost: last.get(r.id) } : r));
}
// One item, mapped with its calculated sold/used figures.
async function mapItemWithUsage(req, row) {
  if (!row) return row;
  const [filled] = await withLastLotCost(req.db, [row]);
  const usage = await loadItemUsage(req, [row.id]);
  return mapItem(filled, usage.get(row.id) || EMPTY_USAGE);
}

const mapItem = (r, u = EMPTY_USAGE) => r && ({
  id: r.id, itemCode: r.item_code, name: r.name, displayName: r.display_name,
  unit: r.unit, itemGroup: r.item_group, itemClass: r.item_class,
  stock: Number(r.stock || 0),
  // stockSold kept for compatibility — always equal to `sold`.
  stockSold: u.sold, sold: u.sold, usedInAssemblies: u.usedInAssemblies,
  soldBreakdown: { sales: u.soldViaSales, outwardToCustomers: u.soldViaOutward, customerReturns: u.returnedByCustomers },
  stockMin: Number(r.stock_min || 0), stockMax: Number(r.stock_max || 0),
  stockReorder: Number(r.stock_reorder || 0),
  avgCost: r.avg_cost != null ? Number(r.avg_cost) : null,
  // 'stock': weighted average of the stock on hand; 'last_lot': no stock
  // left, so this is the last price paid (last lot's landed cost); null: no cost yet.
  avgCostSource: r.avg_cost == null ? null : (Number(r.stock || 0) > 0 ? 'stock' : 'last_lot'),
  costMin: r.cost_min != null ? Number(r.cost_min) : null,
  costMax: r.cost_max != null ? Number(r.cost_max) : null,
  serialTracked: !!r.serial_tracked,
  alert: stockAlert(r),
  notes: r.notes, createdAt: r.created_at, updatedAt: r.updated_at,
});

const mapPurchase = (r) => r && ({
  id: r.id, poNumber: r.po_number, vendorId: r.vendor_id, status: r.status,
  orderDate: r.order_date, expectedDate: r.expected_date,
  receivedDate: r.received_date, invoiceNumber: r.invoice_number,
  currency: r.currency,
  notes: r.notes, createdBy: r.created_by,
  createdAt: r.created_at, updatedAt: r.updated_at,
});

const mapAssemblyPurchaseLink = (r) => r && ({
  id: r.id, assemblyId: r.assembly_id, purchaseId: r.purchase_id,
  componentItemId: r.component_item_id,
  quantity: r.quantity != null ? Number(r.quantity) : null,
  createdBy: r.created_by, createdAt: r.created_at,
});

// Batched readiness check for a set of ON-HOLD mfg_assemblies rows — one
// query for all their BOM lines' components' current stock, not one per
// assembly. Mirrors routes/manufacturing.js's own GET /assemblies batching
// (duplicated rather than imported across route files, same precedent as
// that file's own mapPurchaseForSocket) since readiness is purely a function
// of current stock, never of the link itself (per spec).
async function computeReadyToBuildMap(db, onHoldAssemblies) {
  const map = new Map();
  if (!onHoldAssemblies.length) return map;
  const bomIds = [...new Set(onHoldAssemblies.map((a) => a.bom_id).filter(Boolean))];
  const allBomLines = bomIds.length ? await db('mfg_bom_lines').whereIn('bom_id', bomIds) : [];
  const linesByBom = new Map();
  for (const l of allBomLines) {
    if (!linesByBom.has(l.bom_id)) linesByBom.set(l.bom_id, []);
    linesByBom.get(l.bom_id).push(l);
  }
  // Per-assembly effective lines: this assembly's own edited component list
  // (componentOverrides, recorded on POST /manufacturing/assemblies — see
  // mfgAssemblyMap.js's parsePendingDetails) if it has one, else its BOM's
  // lines — same precedence routes/manufacturing.js's own build/shortage
  // logic uses, so "readyToBuild" here stays consistent with that page.
  const linesByAssembly = new Map();
  for (const asm of onHoldAssemblies) {
    const pending = parsePendingDetails(asm.pending_details);
    const lines = pending?.componentOverrides?.length
      ? pending.componentOverrides.map((o) => ({ component_item_id: o.componentItemId, quantity_per_unit: Number(o.quantityPerUnit) }))
      : (linesByBom.get(asm.bom_id) || []);
    linesByAssembly.set(asm.id, lines);
  }
  const componentItemIds = [...new Set([...linesByAssembly.values()].flat().map((l) => l.component_item_id))];
  const items = componentItemIds.length ? await db('inv_items').whereIn('id', componentItemIds) : [];
  const itemById = new Map(items.map((i) => [i.id, i]));
  for (const asm of onHoldAssemblies) {
    const lines = linesByAssembly.get(asm.id) || [];
    let ready = true;
    for (const line of lines) {
      const item = itemById.get(line.component_item_id);
      const required = Number(line.quantity_per_unit) * Number(asm.quantity_built);
      const available = Number(item?.stock || 0);
      if (available < required) { ready = false; break; }
    }
    map.set(asm.id, ready);
  }
  return map;
}

const mapPurchaseItem = (r) => r && ({
  id: r.id, purchaseId: r.purchase_id, itemId: r.item_id,
  vendorItemCode: r.vendor_item_code,
  quantityOrdered: Number(r.quantity_ordered),
  quantityReceived: Number(r.quantity_received || 0),
  unitCost: Number(r.unit_cost || 0),
  freightCost: Number(r.freight_cost || 0),
  importCharges: Number(r.import_charges || 0),
  leadTimeDays: r.lead_time_days != null ? Number(r.lead_time_days) : null,
  effectiveUnitCost: Number(r.quantity_ordered) > 0
    ? (Number(r.unit_cost || 0) * Number(r.quantity_ordered)
        + Number(r.freight_cost || 0) + Number(r.import_charges || 0))
      / Number(r.quantity_ordered)
    : Number(r.unit_cost || 0),
  // Line total (unitCost*qty + freight + import), in the purchase's own
  // currency — this is the real figure the "Total Lead Time" column was
  // actually showing (a naming bug, nothing to do with lead_time_days);
  // exposed explicitly so the frontend doesn't have to re-derive it.
  totalValue: Math.round((Number(r.unit_cost || 0) * Number(r.quantity_ordered || 0)
    + Number(r.freight_cost || 0) + Number(r.import_charges || 0)) * 100) / 100,
});

const mapSerialUnit = (r) => r && ({
  id: r.id, itemId: r.item_id, lotId: r.lot_id, purchaseItemId: r.purchase_item_id,
  unitNumber: r.unit_number, serialNumber: r.serial_number, createdAt: r.created_at,
});

// Creates one inv_purchase_serial_units row per unit just received, only when
// the item is serial_tracked — mirrors mfg_assembly_units' pattern (created
// with serial_number NULL, assigned later via the Traceability page).
// unit_number continues from whatever's already on file for this item, so
// numbering stays unique per item across every lot it was ever received in,
// not just within this one lot.
async function createSerialUnitsForLot(db, { itemId, lotId, purchaseItemId, quantity }) {
  const item = await db('inv_items').where({ id: itemId }).first();
  if (!item || !item.serial_tracked) return;
  const count = Math.round(Number(quantity));
  if (count <= 0) return;
  const last = await db('inv_purchase_serial_units').where({ item_id: itemId }).orderBy('unit_number', 'desc').first();
  let nextNum = last ? last.unit_number + 1 : 1;
  for (let i = 0; i < count; i++) {
    await db('inv_purchase_serial_units').insert({
      id: 'psu_' + Date.now() + Math.random().toString(36).slice(2, 6),
      item_id: itemId, lot_id: lotId, purchase_item_id: purchaseItemId || null,
      unit_number: nextNum++,
    });
  }
}

// ── Natural "by code" sort for the list endpoints ────────────────────────────
// Ascending by the user-facing code (vendor_code / item_code / po_number):
//  - case, spaces, accents and punctuation are ignored, so "PO-00019",
//    "po 00019" and "PO00019" are treated the same;
//  - digit runs compare as numbers (leading zeros ignored), so
//    EP0009 < EP0016 < EP0100;
//  - records without a code come last, sorted by name (A to Z);
//  - ties are broken by created_at (oldest first), then id — always stable.
// Sorting only; nothing is written back.
function naturalSortTokens(v) {
  const s = String(v ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return s.match(/\d+|\D+/g) || [];
}
function compareNaturalTokens(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i], y = b[i];
    const xNum = /^\d/.test(x), yNum = /^\d/.test(y);
    if (xNum && yNum) {
      const xs = x.replace(/^0+/, ''), ys = y.replace(/^0+/, '');
      if (xs.length !== ys.length) return xs.length - ys.length; // any length, no float precision loss
      if (xs !== ys) return xs < ys ? -1 : 1;
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1; // numbers before letters at the same position
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return a.length - b.length;
}
// { descending: true } flips the code order and the tie-breaks (newest
// created first, then id descending); records without a code still go last.
function sortByCode(rows, codeColumn, { descending = false } = {}) {
  const dir = descending ? -1 : 1;
  const keyed = rows.map((r) => {
    const code = naturalSortTokens(r[codeColumn]);
    return {
      r,
      code,
      hasCode: code.length > 0,
      name: naturalSortTokens(r.name),
      created: r.created_at ? new Date(r.created_at).getTime() : Infinity,
      id: String(r.id ?? ''),
    };
  });
  keyed.sort((a, b) => {
    if (a.hasCode !== b.hasCode) return a.hasCode ? -1 : 1;
    const c = a.hasCode ? compareNaturalTokens(a.code, b.code) * dir : compareNaturalTokens(a.name, b.name);
    if (c) return c;
    if (a.created !== b.created) return (a.created < b.created ? -1 : 1) * dir;
    return (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) * dir;
  });
  return keyed.map((k) => k.r);
}

// Below this tolerance a remaining quantity is treated as zero — same
// rationale/value as stockLots.js's own QTY_EPSILON (DECIMAL(14,2) columns
// can carry fractional units, so an exact-equality check would misfire on
// floating-point noise).
const QTY_EPSILON = 1e-6;

// Reverses one or more Outward issues (inv_stock_issues) together in a
// single DB transaction — adds each issue's consumed quantity back onto the
// EXACT lot(s) it was drawn from (recorded in inv_stock_issue_lots at the
// time of consumption), then removes the issue and its lot rows. This is
// always safe to just add back, regardless of what else has happened to
// that lot since (another, later issue drawing further from it doesn't
// change the math — it's pure additive bookkeeping) — unlike reversing an
// Inward return below, which can't safely subtract if the lot was already
// drawn down by a later issue. Refuses the WHOLE operation (nothing
// partially reversed) if any referenced lot no longer exists at all (e.g.
// the purchase that created it was since deleted) rather than silently
// under-restoring stock — mirrors the safety check DELETE /purchases/:id
// already uses for exactly this kind of "can we cleanly undo this" question.
// Adds one issue's consumed quantity back onto the exact lot(s) it drew from
// and removes its inv_stock_issue_lots rows (the issue row itself is left
// alone). Must run inside the caller's transaction. Shared by reverseIssues
// (delete) and PATCH /issues/:id (quantity edit = reverse, then re-issue).
async function restoreIssueLots(trx, issue, action = 'delete') {
  const issueLots = await trx('inv_stock_issue_lots').where({ issue_id: issue.id });
  for (const il of issueLots) {
    const lot = await trx('inv_stock_lots').where({ id: il.lot_id }).first();
    if (!lot) {
      throw Object.assign(new Error(`Cannot ${action} this transaction — one of the stock lots it drew from no longer exists.`), { httpStatus: 400 });
    }
    await trx('inv_stock_lots').where({ id: il.lot_id }).update({
      quantity_remaining: Number(lot.quantity_remaining) + Number(il.quantity),
    });
  }
  await trx('inv_stock_issue_lots').where({ issue_id: issue.id }).delete();
}

async function reverseIssues(db, issues) {
  const touchedItemIds = new Set();
  await db.transaction(async (trx) => {
    for (const issue of issues) {
      await restoreIssueLots(trx, issue);
      await trx('inv_stock_issues').where({ id: issue.id }).delete();
      touchedItemIds.add(issue.item_id);
    }
    for (const itemId of touchedItemIds) await recomputeItemStock(trx, itemId);
  });
  return [...touchedItemIds];
}

// Reverses one or more Inward (customer-return) transactions
// (inv_stock_returns) together in a single DB transaction — each return
// created exactly one new stock lot (lot_id, stored directly on the return
// row), so reversing means deducting that same quantity back out of that
// lot. Unlike reverseIssues above, this direction genuinely CAN be unsafe:
// if a later Outward issue already drew some of this returned stock back
// out via FIFO, quantity_remaining may now be less than what we'd need to
// remove — refuse the whole operation rather than driving it negative or
// silently under-reversing.
async function reverseReturns(db, returns) {
  const touchedItemIds = new Set();
  await db.transaction(async (trx) => {
    for (const ret of returns) {
      const lot = await trx('inv_stock_lots').where({ id: ret.lot_id }).first();
      if (!lot) {
        throw new Error('Cannot delete this transaction — its stock lot no longer exists.');
      }
      const remaining = Number(lot.quantity_remaining);
      const originalQty = Number(ret.quantity);
      if (remaining < originalQty - QTY_EPSILON) {
        throw new Error('Some of this returned stock has already been issued back out and cannot be safely reversed. Reverse or edit the later Outward transaction(s) first.');
      }
      await trx('inv_stock_lots').where({ id: ret.lot_id }).update({
        quantity_remaining: remaining - originalQty,
      });
      await trx('inv_stock_returns').where({ id: ret.id }).delete();
      touchedItemIds.add(ret.item_id);
    }
    for (const itemId of touchedItemIds) await recomputeItemStock(trx, itemId);
  });
  return [...touchedItemIds];
}

// ── Vendors ───────────────────────────────────────────────────────────────────

// Shared by GET /vendors and GET /purchases/summary — per-vendor AND
// company-wide delivered/ordered totals across every PO line ever placed.
// Per line, in the PO's own currency, rounded to 2 decimals — exactly the
// Vendors page's "Delivered Value" column (frontend invVendorLineValues):
//   delivered = received × unitCost + (freight + import) × min(received / ordered, 1)
//   ordered   = unitCost × ordered + freight + import
// Both are converted to BASE_CURRENCY (INR) using that PO's own historical order-date
// rate (same real-conversion approach already used when stock is actually
// received — see utils/currencyConvert.js's own incident writeup). Vendors
// are genuinely billed in a mix of currencies here, so summing raw numbers
// across POs without converting first would silently add USD to EUR to INR.
// A PO whose historical rate can't be fetched is skipped from the sum
// (rather than guessed) and doesn't block the rest of the list from loading.
async function computePurchaseValueTotals(db) {
  const purchases = await db('inv_purchases');
  const purchaseIds = purchases.map(p => p.id);
  const lines = purchaseIds.length
    ? await db('inv_purchase_items').whereIn('purchase_id', purchaseIds)
    : [];
  const linesByPurchase = new Map();
  for (const line of lines) {
    if (!linesByPurchase.has(line.purchase_id)) linesByPurchase.set(line.purchase_id, []);
    linesByPurchase.get(line.purchase_id).push(line);
  }

  // Rates actually used for each receipt (sql/patch_inv_stock_lots_exchange_rate.sql),
  // and each receipt's own freight/import if it entered them
  // (sql/patch_inv_stock_lots_receipt_charges.sql), per purchase line:
  // [{ qty, rate|null, freightCost|null, importCharges|null }]. A lot without
  // a rate uses the automatic one; without its own freight/import, its share
  // of the line's amortized total (the only option before that patch).
  const lotRatesByLine = new Map();
  const hasChargeCols = lines.length && await db.schema.hasColumn('inv_stock_lots', 'freight_cost');
  if (lines.length && await db.schema.hasColumn('inv_stock_lots', 'exchange_rate')) {
    const lineIds = lines.map((l) => l.id);
    for (let i = 0; i < lineIds.length; i += 1000) {
      const lots = await db('inv_stock_lots').whereIn('purchase_item_id', lineIds.slice(i, i + 1000))
        .andWhere({ source: 'purchase' })
        .select('purchase_item_id', 'quantity_received', 'exchange_rate',
          ...(hasChargeCols ? ['freight_cost', 'import_charges', 'original_freight_cost', 'original_import_charges'] : []));
      for (const l of lots) {
        if (!lotRatesByLine.has(l.purchase_item_id)) lotRatesByLine.set(l.purchase_item_id, []);
        lotRatesByLine.get(l.purchase_item_id).push({
          qty: Number(l.quantity_received || 0), rate: l.exchange_rate != null ? Number(l.exchange_rate) : null,
          // PO-currency amount (this function converts everything itself,
          // below, via deliveredRate) — original_freight_cost/_import_charges
          // when recorded, else (a lot received before those columns existed)
          // freight_cost/import_charges itself, back when those columns still
          // held the PO-currency amount directly.
          freightCost: l.original_freight_cost != null ? Number(l.original_freight_cost) : (l.freight_cost != null ? Number(l.freight_cost) : null),
          importCharges: l.original_import_charges != null ? Number(l.original_import_charges) : (l.import_charges != null ? Number(l.import_charges) : null),
        });
      }
    }
  }

  const num = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
  const round2 = (v) => Math.round(v * 100) / 100;
  const deliveredTotals = new Map();
  const orderedTotals = new Map();
  let grandDelivered = 0;
  let grandOrdered = 0;
  for (const purchase of purchases) {
    const poLines = linesByPurchase.get(purchase.id) || [];
    if (!poLines.length) continue;
    let autoRate = null;
    try { autoRate = await getHistoricalRate(purchase.currency, new Date(purchase.order_date)); } catch { /* may not be needed */ }
    // Ordered value: automatic order-date rate; if unavailable, the average
    // rate stored on this PO's receipts; else the PO can't be priced.
    const storedRates = poLines.flatMap((l) => (lotRatesByLine.get(l.id) || []).filter((x) => x.rate != null && x.qty > 0));
    const storedQty = storedRates.reduce((s, x) => s + x.qty, 0);
    const orderedRate = autoRate ?? (storedQty > 0 ? storedRates.reduce((s, x) => s + x.qty * x.rate, 0) / storedQty : null);
    if (orderedRate == null) continue; // couldn't price this PO — skip it rather than guess, don't fail the whole list
    let delivered = 0;
    let ordered = 0;
    let priceable = true;
    for (const line of poLines) {
      const qtyOrdered = num(line.quantity_ordered);
      const qtyReceived = Math.max(0, num(line.quantity_received));
      const cost = num(line.unit_cost);
      const charges = num(line.freight_cost) + num(line.import_charges);
      // Delivered value: the rates actually used on this line's receipts,
      // weighted by quantity received (automatic rate for older receipts).
      const lineLots = (lotRatesByLine.get(line.id) || []).filter((x) => x.qty > 0);
      let deliveredRate = autoRate;
      if (lineLots.length) {
        if (lineLots.some((x) => x.rate == null) && autoRate == null) { priceable = false; break; }
        const q = lineLots.reduce((s, x) => s + x.qty, 0);
        deliveredRate = lineLots.reduce((s, x) => s + x.qty * (x.rate ?? autoRate), 0) / q;
      } else if (deliveredRate == null) {
        deliveredRate = orderedRate; // nothing received on this line, so its delivered value is 0 anyway
      }
      // Delivered charges: each lot's OWN freight/import if it entered them
      // at receiving, else that lot's share of the line's amortized total —
      // so a line mixing old-style and per-receipt lots still adds up right.
      const deliveredCharges = lineLots.length
        ? lineLots.reduce((s, x) => s + (x.freightCost != null || x.importCharges != null
            ? (x.freightCost || 0) + (x.importCharges || 0)
            : (qtyOrdered > 0 ? charges * (x.qty / qtyOrdered) : 0)), 0)
        : 0;
      delivered += round2(qtyReceived * cost + deliveredCharges) * deliveredRate;
      ordered += (cost * qtyOrdered + charges) * orderedRate;
    }
    if (!priceable) continue;
    deliveredTotals.set(purchase.vendor_id, (deliveredTotals.get(purchase.vendor_id) || 0) + delivered);
    orderedTotals.set(purchase.vendor_id, (orderedTotals.get(purchase.vendor_id) || 0) + ordered);
    grandDelivered += delivered;
    grandOrdered += ordered;
  }
  return { deliveredTotals, orderedTotals, grandDelivered: round2(grandDelivered), grandOrdered: round2(grandOrdered) };
}

router.get('/vendors', async (req, res) => {
  try {
    const rows = sortByCode(await req.db('inv_vendors'), 'vendor_code');
    const vendors = rows.map(mapVendor);
    const round2 = (v) => Math.round(v * 100) / 100;
    const { deliveredTotals, orderedTotals } = await computePurchaseValueTotals(req.db);
    for (const v of vendors) {
      v.totalValue = round2(deliveredTotals.get(v.id) || 0);
      v.orderedValue = round2(orderedTotals.get(v.id) || 0);
      v.totalValueCurrency = BASE_CURRENCY;
    }
    res.json(vendors);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Live display-only currency conversion — does NOT touch any stored amount.
// Returns a "multiply by this" rate, into `to`, for every currency actually
// in use on this tenant's vendors/purchases (plus INR and `to` itself), so
// the frontend's currency-toggle button can convert whatever's on screen
// (already in each row's own real currency) without the user juggling rates
// by hand. Vendors' totalValue (above) is always already in INR — convert
// it with rates[BASE_CURRENCY] same as any other INR amount.
router.get('/fx-rates', async (req, res) => {
  try {
    const to = (req.query.to || BASE_CURRENCY).toUpperCase();
    const vendorCurrencies = await req.db('inv_vendors').distinct('currency');
    const purchaseCurrencies = await req.db('inv_purchases').distinct('currency');
    const currencies = new Set([BASE_CURRENCY, to]);
    for (const r of vendorCurrencies) if (r.currency) currencies.add(String(r.currency).toUpperCase());
    for (const r of purchaseCurrencies) if (r.currency) currencies.add(String(r.currency).toUpperCase());

    const rates = {};
    for (const cur of currencies) {
      try { rates[cur] = await getLatestRate(cur, to); }
      catch { rates[cur] = null; } // couldn't price this currency right now — frontend should leave those amounts in their original currency, not guess
    }
    res.json({ to, rates, asOf: new Date() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/vendors', async (req, res) => {
  try {
    const { vendorCode, name, legalName, vendorGroup, contactName, email, phone,
      address, currency, ratingPrice, ratingQuality, ratingLeadTime, notes } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const id = 'ven_' + Date.now();
    await req.db('inv_vendors').insert({
      id, vendor_code: vendorCode || null, name, legal_name: legalName || null,
      vendor_group: vendorGroup || null, contact_name: contactName || null,
      email: email || null, phone: phone || null, address: address || null,
      currency: currency || 'INR',
      rating_price: ratingPrice != null ? ratingPrice : null,
      rating_quality: ratingQuality != null ? ratingQuality : null,
      rating_lead_time: ratingLeadTime != null ? ratingLeadTime : null,
      notes: notes || null, created_by: req.user?.userId || null,
    });
    const saved = await req.db('inv_vendors').where({ id }).first();
    req.io.to(req.company.slug).emit('inv:vendor_created', mapVendor(saved));
    res.json(mapVendor(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/vendors/:id', async (req, res) => {
  try {
    const b = req.body;
    const updates = { updated_at: new Date() };
    if (b.vendorCode !== undefined) updates.vendor_code = b.vendorCode;
    if (b.name !== undefined) updates.name = b.name;
    if (b.legalName !== undefined) updates.legal_name = b.legalName;
    if (b.vendorGroup !== undefined) updates.vendor_group = b.vendorGroup;
    if (b.contactName !== undefined) updates.contact_name = b.contactName;
    if (b.email !== undefined) updates.email = b.email;
    if (b.phone !== undefined) updates.phone = b.phone;
    if (b.address !== undefined) updates.address = b.address;
    if (b.currency !== undefined) updates.currency = b.currency;
    if (b.ratingPrice !== undefined) updates.rating_price = b.ratingPrice;
    if (b.ratingQuality !== undefined) updates.rating_quality = b.ratingQuality;
    if (b.ratingLeadTime !== undefined) updates.rating_lead_time = b.ratingLeadTime;
    if (b.notes !== undefined) updates.notes = b.notes;
    await req.db('inv_vendors').where({ id: req.params.id }).update(updates);
    const saved = await req.db('inv_vendors').where({ id: req.params.id }).first();
    if (!saved) return res.status(404).json({ error: 'Vendor not found' });
    req.io.to(req.company.slug).emit('inv:vendor_updated', mapVendor(saved));
    res.json(mapVendor(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/vendors/:id', async (req, res) => {
  try {
    const vendor = await req.db('inv_vendors').where({ id: req.params.id }).first();
    if (!vendor) return res.status(404).json({ error: 'Vendor not found' });

    // Real, received stock traced to this vendor is meaningful history —
    // block on that rather than on merely having a purchase order on file.
    const receivedLots = await req.db('inv_stock_lots').where({ vendor_id: req.params.id }).andWhere('quantity_received', '>', 0).first();
    if (receivedLots) {
      const item = await req.db('inv_items').where({ id: receivedLots.item_id }).first();
      return res.status(400).json({ error: `This vendor still has received stock (lot ${receivedLots.lot_ref || receivedLots.id} for "${item?.name || receivedLots.item_id}") and cannot be deleted. Consider archiving it instead.` });
    }

    // Any zero-quantity lots (edge case) and pending/never-received purchase
    // orders for this vendor are harmless leftovers — clean those up so the
    // delete can actually succeed instead of blocking forever.
    const purchases = await req.db('inv_purchases').where({ vendor_id: req.params.id });
    for (const p of purchases) {
      const lines = await req.db('inv_purchase_items').where({ purchase_id: p.id });
      const anyReceived = lines.some(l => Number(l.quantity_received || 0) > 0);
      if (anyReceived) return res.status(400).json({ error: `Purchase "${p.po_number || p.id}" for this vendor has received items and cannot be cleaned up automatically. Delete or reassign that purchase first.` });
    }
    for (const p of purchases) {
      const lineIds = (await req.db('inv_purchase_items').where({ purchase_id: p.id })).map(l => l.id);
      if (lineIds.length) await req.db('inv_stock_lots').whereIn('purchase_item_id', lineIds).delete();
      await req.db('inv_purchase_items').where({ purchase_id: p.id }).delete();
    }
    await req.db('inv_purchases').where({ vendor_id: req.params.id }).delete();
    await req.db('inv_stock_lots').where({ vendor_id: req.params.id }).delete();

    await req.db('inv_vendors').where({ id: req.params.id }).delete();
    req.io.to(req.company.slug).emit('inv:vendor_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ── Items ─────────────────────────────────────────────────────────────────────

router.get('/items', async (req, res) => {
  try {
    let q = req.db('inv_items');
    if (req.query.group) q = q.where({ item_group: req.query.group });
    if (req.query.serialTracked === 'true') q = q.where({ serial_tracked: true });
    if (req.query.alerts === 'true') {
      // Only return items that are below min or at reorder level
      q = q.whereRaw('(stock_min > 0 AND stock < stock_min) OR (stock_reorder > 0 AND stock <= stock_reorder)');
    }
    const rows = await withLastLotCost(req.db, sortByCode(await q, 'item_code'));
    const usage = await loadItemUsage(req); // grouped sums for every item at once
    res.json(rows.map((r) => mapItem(r, usage.get(r.id) || EMPTY_USAGE)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Total value of everything on hand — sum of (stock × avgCost) across every
// item, for the summary tile at the top of the Inventory page. avgCost is
// the weighted-average cost already maintained on each item (see
// recomputeItemStock in utils/stockLots.js) rather than sale price, since
// this module has no per-item sale price — that only exists per-sale-line.
router.get('/items/summary', async (req, res) => {
  try {
    const rows = await req.db('inv_items').select('stock', 'avg_cost');
    let totalStockValue = 0;
    for (const r of rows) totalStockValue += Number(r.stock || 0) * Number(r.avg_cost || 0);
    res.json({ totalItems: rows.length, totalStockValue, asOf: new Date() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Duplicate item suggestions ────────────────────────────────────────────────
// Suggests items that are probably the same part, for the user to review and
// merge or dismiss. Nothing is ever merged automatically. Scoring lives in
// src/utils/itemDuplicates.js. Registered before GET /items/:id so these
// paths are never read as an item id.

const mapDuplicateItem = (r) => r && ({
  id: r.id, itemCode: r.item_code, name: r.name, displayName: r.display_name,
  itemGroup: r.item_group, itemClass: r.item_class, unit: r.unit,
  stock: Number(r.stock || 0), serialTracked: !!r.serial_tracked,
});
const loadItemsForDuplicates = (db) => db('inv_items')
  .select('id', 'item_code', 'name', 'display_name', 'unit', 'item_group', 'item_class', 'stock', 'serial_tracked');
// Pairs are stored smaller id first, so (A,B) and (B,A) are the same pair.
const orderedPair = (a, b) => (a < b ? [a, b] : [b, a]);

// dbo.inv_item_duplicate_dismissals comes from
// sql/patch_inv_item_duplicate_dismissals.sql (run per tenant). Cached once
// it exists; until then suggestions work but nothing can be dismissed.
const dismissalTableByCompany = new Map();
async function hasDismissalTable(req) {
  const key = req.company?.slug;
  if (dismissalTableByCompany.get(key)) return true;
  const exists = await req.db.schema.hasTable('inv_item_duplicate_dismissals');
  if (exists) dismissalTableByCompany.set(key, true);
  return exists;
}
const DISMISSAL_TABLE_MISSING = 'Dismissing suggestions is not set up for this company yet — run sql/patch_inv_item_duplicate_dismissals.sql on its database.';

function readPairIds(req) {
  const src = { ...(req.query || {}), ...(req.body || {}) };
  const a = String(src.itemAId || '').trim();
  const b = String(src.itemBId || '').trim();
  if (!a || !b) return { error: 'itemAId and itemBId are required' };
  if (a === b) return { error: 'Choose two different items' };
  return { pair: orderedPair(a, b) };
}

// GET /items/duplicate-suggestions?minScore=0.6&limit=200
router.get('/items/duplicate-suggestions', async (req, res) => {
  try {
    const minScore = req.query.minScore === undefined || req.query.minScore === '' ? 0.6 : Number(req.query.minScore);
    if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) return res.status(400).json({ error: 'minScore must be a number between 0 and 1' });
    const limit = req.query.limit === undefined || req.query.limit === '' ? 200 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return res.status(400).json({ error: 'limit must be a whole number from 1 to 1000' });

    const slug = req.company?.slug;
    const items = await loadItemsForDuplicates(req.db);
    let cached = duplicateCache.get(slug);
    const fromCache = !!cached && Date.now() - cached.at < DUPLICATE_CACHE_MS;
    if (!fromCache) {
      const purchaseLines = await req.db('inv_purchase_items as pi')
        .join('inv_purchases as p', 'p.id', 'pi.purchase_id')
        .select('pi.item_id', 'pi.vendor_item_code', 'pi.unit_cost', 'p.vendor_id', 'p.currency');
      cached = { at: Date.now(), pairs: findDuplicatePairs(items, purchaseLines, normalizeForMatch) };
      duplicateCache.set(slug, cached);
    }

    const dismissed = new Set();
    if (await hasDismissalTable(req)) {
      for (const d of await req.db('inv_item_duplicate_dismissals').select('item_a_id', 'item_b_id')) dismissed.add(d.item_a_id + '|' + d.item_b_id);
    }
    const itemById = new Map(items.map((i) => [i.id, i]));
    const visible = cached.pairs.filter((p) => p.score >= minScore
      && itemById.has(p.itemAId) && itemById.has(p.itemBId)
      && !dismissed.has(orderedPair(p.itemAId, p.itemBId).join('|')));

    res.json({
      pairs: visible.slice(0, limit).map((p) => ({
        itemA: mapDuplicateItem(itemById.get(p.itemAId)), itemB: mapDuplicateItem(itemById.get(p.itemBId)),
        score: p.score, confidence: p.confidence, reasons: p.reasons,
      })),
      total: visible.length, minScore, generatedAt: new Date(cached.at), fromCache,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /items/duplicate-suggestions/dismiss — { itemAId, itemBId }: "not duplicates".
router.post('/items/duplicate-suggestions/dismiss', async (req, res) => {
  try {
    const { pair, error } = readPairIds(req);
    if (error) return res.status(400).json({ error });
    const found = await req.db('inv_items').whereIn('id', pair).select('id');
    if (found.length !== 2) return res.status(404).json({ error: 'Item not found' });
    if (!(await hasDismissalTable(req))) return res.status(503).json({ error: DISMISSAL_TABLE_MISSING });
    try {
      await req.db('inv_item_duplicate_dismissals').insert({
        id: 'dupd_' + Date.now() + Math.random().toString(36).slice(2, 8),
        item_a_id: pair[0], item_b_id: pair[1], dismissed_by: req.user?.userId || null,
      });
    } catch (e) {
      if (!isImportUniqueViolation(e)) throw e; // already dismissed — fine
    }
    req.io.to(req.company.slug).emit('inv:duplicate_dismissed', { itemAId: pair[0], itemBId: pair[1] });
    res.json({ itemAId: pair[0], itemBId: pair[1], dismissed: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /items/duplicate-suggestions/dismiss?itemAId=..&itemBId=.. — undo.
router.delete('/items/duplicate-suggestions/dismiss', async (req, res) => {
  try {
    const { pair, error } = readPairIds(req);
    if (error) return res.status(400).json({ error });
    if (!(await hasDismissalTable(req))) return res.status(503).json({ error: DISMISSAL_TABLE_MISSING });
    const removed = await req.db('inv_item_duplicate_dismissals').where({ item_a_id: pair[0], item_b_id: pair[1] }).delete();
    if (!removed) return res.status(404).json({ error: 'This pair was not dismissed' });
    req.io.to(req.company.slug).emit('inv:duplicate_undismissed', { itemAId: pair[0], itemBId: pair[1] });
    res.json({ itemAId: pair[0], itemBId: pair[1], dismissed: false });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /items/similar?name=..&code=..&excludeId=.. — up to 5 existing items
// that look like the given name/code (warning when adding/importing an item).
router.get('/items/similar', async (req, res) => {
  try {
    const name = String(req.query.name || '').trim();
    const code = String(req.query.code || '').trim();
    if (!name && !code) return res.status(400).json({ error: 'name or code is required' });
    const minScore = req.query.minScore === undefined || req.query.minScore === '' ? 0.5 : Number(req.query.minScore);
    if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) return res.status(400).json({ error: 'minScore must be a number between 0 and 1' });
    const excludeId = String(req.query.excludeId || '').trim();
    const items = (await loadItemsForDuplicates(req.db)).filter((i) => i.id !== excludeId);
    const matches = findSimilarItems({ name, code }, items, normalizeForMatch, { limit: 5, minScore });
    res.json({
      matches: matches.map((m) => ({ item: mapDuplicateItem(m.item), score: m.score, confidence: m.confidence, reasons: m.reasons })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/items/:id', async (req, res) => {
  try {
    const row = await req.db('inv_items').where({ id: req.params.id }).first();
    if (!row) return res.status(404).json({ error: 'Item not found' });
    res.json(await mapItemWithUsage(req, row));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/items', async (req, res) => {
  try {
    const { itemCode, name, displayName, unit, itemGroup, itemClass,
      stockMin, stockMax, stockReorder, serialTracked, notes } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const id = 'item_' + Date.now();
    await req.db('inv_items').insert({
      id, item_code: itemCode || null, name, display_name: displayName || null,
      unit: unit || 'pcs', item_group: itemGroup || null, item_class: itemClass || null,
      stock_min: stockMin != null ? stockMin : 0,
      stock_max: stockMax != null ? stockMax : 0,
      stock_reorder: stockReorder != null ? stockReorder : 0,
      serial_tracked: serialTracked ? 1 : 0,
      notes: notes || null, created_by: req.user?.userId || null,
    });
    const saved = await req.db('inv_items').where({ id }).first();
    req.io.to(req.company.slug).emit('inv:item_created', await mapItemWithUsage(req, saved));
    res.json(await mapItemWithUsage(req, saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/items/:id', async (req, res) => {
  try {
    const b = req.body;
    const updates = { updated_at: new Date() };
    if (b.itemCode !== undefined) updates.item_code = b.itemCode;
    if (b.name !== undefined) updates.name = b.name;
    if (b.displayName !== undefined) updates.display_name = b.displayName;
    if (b.unit !== undefined) updates.unit = b.unit;
    if (b.itemGroup !== undefined) updates.item_group = b.itemGroup;
    if (b.itemClass !== undefined) updates.item_class = b.itemClass;
    if (b.stockMin !== undefined) updates.stock_min = b.stockMin;
    if (b.stockMax !== undefined) updates.stock_max = b.stockMax;
    if (b.stockReorder !== undefined) updates.stock_reorder = b.stockReorder;
    if (b.serialTracked !== undefined) updates.serial_tracked = b.serialTracked ? 1 : 0;
    if (b.notes !== undefined) updates.notes = b.notes;
    await req.db('inv_items').where({ id: req.params.id }).update(updates);
    const saved = await req.db('inv_items').where({ id: req.params.id }).first();
    if (!saved) return res.status(404).json({ error: 'Item not found' });
    req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, saved));
    res.json(await mapItemWithUsage(req, saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/items/:id', async (req, res) => {
  try {
    const item = await req.db('inv_items').where({ id: req.params.id }).first();
    if (!item) return res.status(404).json({ error: 'Item not found' });

    // Block only on real, meaningful history — not on merely having once
    // appeared on a purchase order line. A pending/never-received purchase
    // line has no downstream consequence and gets cleaned up automatically
    // below instead of blocking the delete outright.
    const soldAsProduct = await req.db('sale_items').where({ item_id: req.params.id }).first();
    if (soldAsProduct) return res.status(400).json({ error: 'This item has sales history and cannot be deleted.' });

    const usedInBom = await req.db('mfg_boms').where({ product_item_id: req.params.id }).first();
    if (usedInBom) return res.status(400).json({ error: `This item is the product of BOM "${usedInBom.name}" and cannot be deleted. Delete that BOM first.` });

    // Only count component usage in BOMs that still exist — mfg_bom_lines
    // rows are supposed to be deleted along with their BOM, but check
    // defensively rather than assume that cascade always ran cleanly.
    const usedAsComponent = await req.db('mfg_bom_lines')
      .where({ component_item_id: req.params.id })
      .whereExists(function () { this.select('*').from('mfg_boms').whereRaw('mfg_boms.id = mfg_bom_lines.bom_id'); })
      .first();
    if (usedAsComponent) return res.status(400).json({ error: 'This item is used as a component in a BOM and cannot be deleted.' });

    // An 'on_hold' assembly never actually consumed stock or produced this
    // item — nothing has really been "built" yet — so it shouldn't count
    // here any more than a reversed one does.
    const usedInAssembly = await req.db('mfg_assemblies').where({ product_item_id: req.params.id }).whereNotIn('status', ['reversed', 'on_hold']).first();
    if (usedInAssembly) return res.status(400).json({ error: 'This item has been built via an active assembly and cannot be deleted.' });

    // Only count component consumption from assemblies that are still
    // active — a reversed assembly's items rows are supposed to be deleted
    // during reversal, but check defensively (joined against the assembly's
    // current status) in case an assembly got stuck in a bad state before
    // that fix, rather than trusting leftover rows are never present.
    const consumedInAssembly = await req.db('mfg_assembly_items')
      .where({ component_item_id: req.params.id })
      .whereExists(function () {
        this.select('*').from('mfg_assemblies')
          .whereRaw('mfg_assemblies.id = mfg_assembly_items.assembly_id')
          .whereNot({ status: 'reversed' });
      })
      .first();
    if (consumedInAssembly) return res.status(400).json({ error: 'This item has been consumed in an active assembly and cannot be deleted.' });

    const orderedByCustomer = await req.db('customer_purchase_order_items').where({ item_id: req.params.id }).first();
    if (orderedByCustomer) return res.status(400).json({ error: 'This item appears on a customer purchase order and cannot be deleted.' });

    // Real, received stock is meaningful history — block on that.
    const receivedLots = await req.db('inv_stock_lots').where({ item_id: req.params.id }).andWhere('quantity_received', '>', 0).first();
    if (receivedLots) {
      const sourceLabel = { purchase: 'a purchase order', assembly: 'a manufacturing assembly', manual: 'a manual stock adjustment', customer_return: 'a customer return (Inward)' }[receivedLots.source] || 'stock history';
      return res.status(400).json({ error: `This item still has received stock from ${sourceLabel} (lot ${receivedLots.lot_ref || receivedLots.id}) and cannot be deleted. Consider archiving it instead.` });
    }

    // Anything left at this point is harmless leftovers from pending/
    // never-received purchase lines, zero-quantity stock lots, adjustments,
    // and issues — clean those up so the delete can actually succeed.
    const purchaseLineIds = (await req.db('inv_purchase_items').where({ item_id: req.params.id })).map(l => l.id);
    if (purchaseLineIds.length) {
      await req.db('inv_stock_lots').whereIn('purchase_item_id', purchaseLineIds).delete();
      await req.db('inv_purchase_items').whereIn('id', purchaseLineIds).delete();
    }
    await req.db('inv_stock_lots').where({ item_id: req.params.id }).delete();
    await req.db('inv_stock_issues').where({ item_id: req.params.id }).delete();
    await req.db('inv_stock_returns').where({ item_id: req.params.id }).delete();
    await req.db('inv_stock_adjustments').where({ item_id: req.params.id }).delete();
    await req.db('inv_items').where({ id: req.params.id }).delete();
    req.io.to(req.company.slug).emit('inv:item_deleted', { id: req.params.id });
    res.json({ success: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ── Merge two items that are the same part ───────────────────────────────────
// GET  /items/:id/merge-preview?into=<targetId>  — what would happen
// POST /items/:id/merge  { intoItemId, confirm: true }  — do it
// :id is the SOURCE (merged in and removed); the target is kept with its own
// code/name/settings. Every row that points at the source is repointed to the
// target in ONE transaction; stock lots are moved as they are, so FIFO
// history and costs stay intact, then the target's stock/avg cost are
// recomputed. Nothing is merged without an explicit confirm.

// Every column that holds an inventory item id (see the merge report).
// `optional` tables come from later patches and may be missing on a tenant.
const ITEM_REFERENCES = [
  { key: 'stockLots', table: 'inv_stock_lots', column: 'item_id', label: 'Stock lots' },
  { key: 'purchaseLines', table: 'inv_purchase_items', column: 'item_id', label: 'Purchase order lines' },
  { key: 'serialUnits', table: 'inv_purchase_serial_units', column: 'item_id', label: 'Serial numbers' },
  { key: 'issues', table: 'inv_stock_issues', column: 'item_id', label: 'Outward (issues)' },
  { key: 'returns', table: 'inv_stock_returns', column: 'item_id', label: 'Inward (returns)', optional: true },
  { key: 'adjustments', table: 'inv_stock_adjustments', column: 'item_id', label: 'Stock adjustments' },
  { key: 'boms', table: 'mfg_boms', column: 'product_item_id', label: 'BOMs (as finished good)' },
  { key: 'bomLines', table: 'mfg_bom_lines', column: 'component_item_id', label: 'BOM component lines' },
  { key: 'assemblies', table: 'mfg_assemblies', column: 'product_item_id', label: 'Assemblies (as finished good)' },
  { key: 'assemblyItems', table: 'mfg_assembly_items', column: 'component_item_id', label: 'Assembly component usage' },
  { key: 'assemblyPurchaseLinks', table: 'mfg_assembly_purchase_links', column: 'component_item_id', label: 'Assembly–purchase links', optional: true },
  { key: 'customerPoLines', table: 'customer_purchase_order_items', column: 'item_id', label: 'Customer PO lines' },
  { key: 'saleLines', table: 'sale_items', column: 'item_id', label: 'Sales lines' },
];

const mapMergeItem = (r, u = EMPTY_USAGE) => r && ({
  id: r.id, itemCode: r.item_code, name: r.name, itemGroup: r.item_group, itemClass: r.item_class,
  unit: r.unit, stock: Number(r.stock || 0), stockSold: u.sold, sold: u.sold, usedInAssemblies: u.usedInAssemblies,
  avgCost: r.avg_cost != null ? Number(r.avg_cost) : null, serialTracked: !!r.serial_tracked,
});
const itemLabel = (r) => (r.item_code ? `${r.item_code} – ${r.name}` : r.name);
const mergeChunks = (arr, n = 1000) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, (i + 1) * n));

// Which optional tables exist on this tenant (cached per company).
const mergeTablesByCompany = new Map();
async function existingMergeTables(req) {
  const key = req.company?.slug;
  if (mergeTablesByCompany.has(key)) return mergeTablesByCompany.get(key);
  const set = new Set();
  for (const t of [...new Set([...ITEM_REFERENCES.map((r) => r.table), 'inv_item_duplicate_dismissals'])]) {
    if (await req.db.schema.hasTable(t)) set.add(t);
  }
  // Only cache once everything is there, so a patch run later is picked up.
  if (set.has('inv_stock_returns') && set.has('mfg_assembly_purchase_links') && set.has('inv_item_duplicate_dismissals')) mergeTablesByCompany.set(key, set);
  return set;
}

// The logged-in user's name for the merge note (these routes don't require
// a login; when the request carries a valid token for this company it's used).
async function mergeUserName(req) {
  let userId = req.user?.userId || req.auth?.userId || null;
  if (!userId) {
    const header = req.headers?.authorization || '';
    if (header.startsWith('Bearer ')) {
      try {
        const payload = verifyToken(header.slice(7));
        if (!payload.slug || !req.company?.slug || payload.slug === req.company.slug) userId = payload.userId || null;
      } catch { /* not logged in */ }
    }
  }
  if (!userId) return { userId: null, name: 'unknown user' };
  const user = await req.db('users').where({ id: userId }).first();
  return user ? { userId, name: user.name } : { userId: null, name: 'unknown user' };
}

// Everything the preview shows and the merge re-checks. Reads only.
async function buildMergePlan(req, sourceId, targetId) {
  if (!targetId) return { status: 400, error: 'Choose the item to merge into' };
  if (sourceId === targetId) return { status: 400, error: "An item can't be merged into itself" };
  const source = await req.db('inv_items').where({ id: sourceId }).first();
  if (!source) return { status: 400, error: 'Item to merge not found' };
  const target = await req.db('inv_items').where({ id: targetId }).first();
  if (!target) return { status: 400, error: 'Item to merge into not found' };

  const tables = await existingMergeTables(req);
  const usage = await loadItemUsage(req, [sourceId, targetId]);
  const sourceUsage = usage.get(sourceId) || EMPTY_USAGE;
  const targetUsage = usage.get(targetId) || EMPTY_USAGE;
  const blockingErrors = [];
  const warnings = [];
  const clashes = [];
  const block = (code, message) => blockingErrors.push({ code, message });
  const warn = (code, message) => warnings.push({ code, message });

  // ── Item settings ──
  if (String(source.unit || '').trim().toLowerCase() !== String(target.unit || '').trim().toLowerCase()) {
    block('DIFFERENT_UNITS', `The items use different units (${source.unit} vs ${target.unit}), so their stock can't be added together.`);
  }
  if (!!source.serial_tracked !== !!target.serial_tracked) {
    block('SERIAL_TRACKING_DIFFERS', `${itemLabel(source.serial_tracked ? source : target)} is serial-tracked and ${itemLabel(source.serial_tracked ? target : source)} is not.`);
  }
  if ((source.item_group || '') !== (target.item_group || '')) warn('DIFFERENT_GROUP', `Different item groups ("${source.item_group || '-'}" vs "${target.item_group || '-'}"); the target's group is kept.`);
  if ((source.item_class || '') !== (target.item_class || '')) warn('DIFFERENT_CLASS', `Different item classes ("${source.item_class || '-'}" vs "${target.item_class || '-'}"); the target's class is kept.`);

  // ── Counts of rows to move ──
  const moves = [];
  for (const ref of ITEM_REFERENCES) {
    if (!tables.has(ref.table)) continue;
    const row = await req.db(ref.table).where({ [ref.column]: sourceId }).count({ n: '*' }).first();
    const count = Number(row?.n || 0);
    if (count) moves.push({ key: ref.key, table: ref.table, column: ref.column, label: ref.label, count });
  }

  // ── BOMs ──
  const sourceBom = await req.db('mfg_boms').where({ product_item_id: sourceId }).first();
  const targetBom = await req.db('mfg_boms').where({ product_item_id: targetId }).first();
  if (sourceBom && targetBom) {
    block('BOTH_HAVE_BOM', `Both items are the finished good of a BOM ("${sourceBom.name}" and "${targetBom.name}") and an item can only have one BOM. Delete or change one of those BOMs first.`);
  }
  const lines = await req.db('mfg_bom_lines').whereIn('component_item_id', [sourceId, targetId]);
  const bomIds = [...new Set(lines.map((l) => l.bom_id))];
  const bomsById = new Map();
  for (const ids of mergeChunks(bomIds)) for (const b of await req.db('mfg_boms').whereIn('id', ids)) bomsById.set(b.id, b);
  const bomLineMerges = []; // [{ bomId, keepLineId, dropLineId, quantity }]
  for (const bomId of bomIds) {
    const bom = bomsById.get(bomId);
    if (!bom) continue;
    const s = lines.filter((l) => l.bom_id === bomId && l.component_item_id === sourceId);
    const t = lines.filter((l) => l.bom_id === bomId && l.component_item_id === targetId);
    if (s.length && t.length) {
      const total = [...s, ...t].reduce((n, l) => n + Number(l.quantity_per_unit), 0);
      bomLineMerges.push({ bomId, keepLineId: t[0].id, dropLineIds: [...s, ...t.slice(1)].map((l) => l.id), quantity: total });
      const msg = `BOM "${bom.name}" uses both items; they become one line of ${total} per unit (${s.map((l) => Number(l.quantity_per_unit)).join(' + ')} + ${t.map((l) => Number(l.quantity_per_unit)).join(' + ')}).`;
      warn('SAME_BOM', msg);
      clashes.push({ type: 'bom_lines_combined', bomId, bomName: bom.name, quantityPerUnit: total, message: msg });
    }
  }
  // A BOM would end up using its own finished good as a component.
  for (const [fgBom, otherId] of [[sourceBom, targetId], [targetBom, sourceId]]) {
    if (fgBom && lines.some((l) => l.bom_id === fgBom.id && l.component_item_id === otherId)) {
      block('BOM_WOULD_USE_ITSELF', `BOM "${fgBom.name}" makes one of these items and uses the other as a component, so after merging it would use its own finished good. Remove that component line first.`);
    }
  }

  // ── Assembly–purchase links: one row per (assembly, purchase, component) ──
  const linkMerges = []; // [{ keepId, dropId, quantity }]
  if (tables.has('mfg_assembly_purchase_links')) {
    const links = await req.db('mfg_assembly_purchase_links').whereIn('component_item_id', [sourceId, targetId]);
    for (const s of links.filter((l) => l.component_item_id === sourceId)) {
      const t = links.find((l) => l.component_item_id === targetId && l.assembly_id === s.assembly_id && l.purchase_id === s.purchase_id);
      if (!t) continue;
      const quantity = s.quantity == null && t.quantity == null ? null : Number(s.quantity || 0) + Number(t.quantity || 0);
      linkMerges.push({ keepId: t.id, dropId: s.id, quantity });
      clashes.push({ type: 'purchase_links_combined', assemblyId: s.assembly_id, purchaseId: s.purchase_id, quantity, message: 'An assembly was linked to the same purchase for both items; the two links become one (quantities added).' });
    }
  }

  // ── On-hold assembly plans (JSON) that mention the source ──
  const pendingAssemblies = (await req.db('mfg_assemblies').whereNotNull('pending_details')
    .where('pending_details', 'like', `%${sourceId}%`))
    .filter((a) => { const p = parsePendingDetails(a.pending_details); return p && (p.componentOverrides.some((o) => o.componentItemId === sourceId) || p.componentSerials[sourceId]); });
  if (pendingAssemblies.length) {
    moves.push({ key: 'onHoldPlans', table: 'mfg_assemblies', column: 'pending_details', label: 'On-hold assembly plans', count: pendingAssemblies.length });
  }

  // ── "Not duplicates" rows involving the source (deleted by the merge) ──
  let dismissalCount = 0;
  if (tables.has('inv_item_duplicate_dismissals')) {
    const row = await req.db('inv_item_duplicate_dismissals').where({ item_a_id: sourceId }).orWhere({ item_b_id: sourceId }).count({ n: '*' }).first();
    dismissalCount = Number(row?.n || 0);
    if (dismissalCount) {
      clashes.push({ type: 'duplicate_dismissals_removed', count: dismissalCount, message: `${dismissalCount} "not duplicates" mark(s) involving ${itemLabel(source)} are removed (that item no longer exists after the merge).` });
    }
  }

  // ── Other things worth knowing ──
  const purchaseLines = await req.db('inv_purchase_items').whereIn('item_id', [sourceId, targetId]).select('purchase_id', 'item_id');
  const sharedPurchases = [...new Set(purchaseLines.filter((l) => l.item_id === sourceId).map((l) => l.purchase_id))]
    .filter((pid) => purchaseLines.some((l) => l.item_id === targetId && l.purchase_id === pid));
  if (sharedPurchases.length) {
    warn('SAME_PURCHASE_ORDER', `${sharedPurchases.length} purchase order(s) have lines for both items; they stay as separate lines (each keeps its own receipts).`);
  }
  if (tables.has('customer_purchase_order_items')) {
    const cpoLines = await req.db('customer_purchase_order_items').whereIn('item_id', [sourceId, targetId]).select('purchase_order_id', 'item_id');
    const sharedCpo = [...new Set(cpoLines.filter((l) => l.item_id === sourceId).map((l) => l.purchase_order_id))]
      .filter((pid) => cpoLines.some((l) => l.item_id === targetId && l.purchase_order_id === pid));
    if (sharedCpo.length) warn('SAME_CUSTOMER_PO', `${sharedCpo.length} customer PO(s) have lines for both items; they stay as separate lines.`);
  }
  if (sourceBom && !targetBom) warn('BOM_MOVES', `BOM "${sourceBom.name}" will make ${itemLabel(target)} instead.`);
  const serialCount = moves.find((m) => m.table === 'inv_purchase_serial_units')?.count || 0;
  if (serialCount) warn('SERIALS_RENUMBERED', `${serialCount} serial number record(s) move to ${itemLabel(target)} and get unit numbers after its existing ones (the serial numbers themselves don't change).`);

  // ── Stock after merge (from the remaining lots, same formula as recomputeItemStock) ──
  const lots = await req.db('inv_stock_lots').whereIn('item_id', [sourceId, targetId]).andWhere('quantity_remaining', '>', 0);
  const stockAfter = lots.reduce((n, l) => n + Number(l.quantity_remaining), 0);
  const valueAfter = lots.reduce((n, l) => n + Number(l.quantity_remaining) * Number(l.unit_cost), 0);
  const avgCostAfter = stockAfter > 0 ? Math.round((valueAfter / stockAfter) * 100) / 100 : null;
  warn('STOCK_AFTER', `Stock after merge: ${stockAfter} ${target.unit || ''}`.trim());

  // Every key always present (0 when nothing to move), e.g.
  // { purchaseLines: 3, stockLots: 2, bomLines: 1, ... }.
  const counts = Object.fromEntries(ITEM_REFERENCES.map((r) => [r.key, 0]));
  for (const m of moves) counts[m.key] = m.count;
  counts.onHoldPlans = counts.onHoldPlans || 0;
  counts.duplicateDismissals = dismissalCount;

  return {
    source, target, tables, blockingErrors, warnings, clashes, moves, counts,
    stockAfter, avgCostAfter, sourceUsage, targetUsage,
    // After the merge every sale/Outward/return row points at the target, so
    // its calculated "sold" is the two items' parts added together.
    stockSoldAfter: Math.max(0, Math.round((sourceUsage.soldViaSales + targetUsage.soldViaSales
      + sourceUsage.soldViaOutward + targetUsage.soldViaOutward
      - sourceUsage.returnedByCustomers - targetUsage.returnedByCustomers) * 100) / 100),
    sourceBom, bomLineMerges, linkMerges, pendingAssemblies, sharedPurchases,
  };
}

function mergePreviewBody(plan) {
  return {
    source: mapMergeItem(plan.source, plan.sourceUsage),
    target: mapMergeItem(plan.target, plan.targetUsage),
    canMerge: plan.blockingErrors.length === 0,
    blockingErrors: plan.blockingErrors,
    warnings: plan.warnings,
    clashes: plan.clashes,
    counts: plan.counts,
    stockAfterMerge: plan.stockAfter,
    avgCostAfterMerge: plan.avgCostAfter,
    moves: plan.moves,
    after: { stock: plan.stockAfter, avgCost: plan.avgCostAfter, stockSold: plan.stockSoldAfter },
  };
}

router.get('/items/:id/merge-preview', async (req, res) => {
  try {
    const plan = await buildMergePlan(req, req.params.id, String(req.query.into || '').trim());
    if (plan.error) return res.status(plan.status).json({ error: plan.error });
    res.json(mergePreviewBody(plan));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/items/:id/merge', async (req, res) => {
  try {
    const { intoItemId, confirm } = req.body || {};
    if (confirm !== true) return res.status(400).json({ error: 'Merging can\'t be undone — send "confirm": true to merge.' });
    const plan = await buildMergePlan(req, req.params.id, String(intoItemId || '').trim());
    if (plan.error) return res.status(plan.status).json({ error: plan.error });
    if (plan.blockingErrors.length) {
      return res.status(400).json({ error: plan.blockingErrors.map((b) => b.message).join(' '), ...mergePreviewBody(plan) });
    }
    const { source, target, tables } = plan;
    const sourceId = source.id; const targetId = target.id;
    const who = await mergeUserName(req);
    const today = (() => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; })();
    const note = `Merged from ${itemLabel(source)} on ${today} by ${who.name}`;
    const affectedBomIds = new Set();
    const affectedPurchaseIds = new Set();
    const affectedAssemblyIds = new Set();
    const moved = {};

    await req.db.transaction(async (trx) => {
      // 1) Clashes first: BOMs with both items -> one line with the summed quantity.
      for (const m of plan.bomLineMerges) {
        await trx('mfg_bom_lines').where({ id: m.keepLineId }).update({ quantity_per_unit: m.quantity });
        for (const ids of mergeChunks(m.dropLineIds)) await trx('mfg_bom_lines').whereIn('id', ids).delete();
        affectedBomIds.add(m.bomId);
      }
      //    Assembly–purchase links for both items -> one link (quantities added).
      for (const m of plan.linkMerges) {
        await trx('mfg_assembly_purchase_links').where({ id: m.keepId }).update({ quantity: m.quantity });
        await trx('mfg_assembly_purchase_links').where({ id: m.dropId }).delete();
      }

      // 2) Serial numbers: continue the target's unit numbering.
      if (tables.has('inv_purchase_serial_units')) {
        const last = await trx('inv_purchase_serial_units').where({ item_id: targetId }).orderBy('unit_number', 'desc').first();
        let next = last ? Number(last.unit_number) + 1 : 1;
        const units = await trx('inv_purchase_serial_units').where({ item_id: sourceId }).orderBy('unit_number', 'asc');
        for (const u of units) await trx('inv_purchase_serial_units').where({ id: u.id }).update({ item_id: targetId, unit_number: next++ });
        if (units.length) moved.inv_purchase_serial_units = units.length;
      }

      // 3) Every other reference: source -> target.
      for (const ref of ITEM_REFERENCES) {
        if (!tables.has(ref.table) || ref.table === 'inv_purchase_serial_units') continue;
        if (ref.table === 'mfg_boms' || ref.table === 'mfg_bom_lines') {
          const rows = await trx(ref.table).where({ [ref.column]: sourceId }).select(ref.table === 'mfg_boms' ? 'id' : 'bom_id');
          rows.forEach((r) => affectedBomIds.add(r.id || r.bom_id));
        }
        if (ref.table === 'inv_purchase_items') {
          (await trx(ref.table).where({ item_id: sourceId }).select('purchase_id')).forEach((r) => affectedPurchaseIds.add(r.purchase_id));
        }
        if (ref.table === 'mfg_assemblies') {
          (await trx(ref.table).where({ product_item_id: sourceId }).select('id')).forEach((r) => affectedAssemblyIds.add(r.id));
        }
        const n = await trx(ref.table).where({ [ref.column]: sourceId }).update({ [ref.column]: targetId });
        if (n) moved[ref.table] = (moved[ref.table] || 0) + Number(n);
      }

      // 4) On-hold assembly plans (JSON): component lists and typed serials.
      for (const a of plan.pendingAssemblies) {
        const p = parsePendingDetails(a.pending_details);
        const overrides = [];
        for (const o of p.componentOverrides) {
          const id = o.componentItemId === sourceId ? targetId : o.componentItemId;
          const existing = overrides.find((x) => x.componentItemId === id);
          if (existing) existing.quantityPerUnit = Number(existing.quantityPerUnit) + Number(o.quantityPerUnit);
          else overrides.push({ ...o, componentItemId: id });
        }
        const serials = { ...p.componentSerials };
        if (serials[sourceId]) {
          serials[targetId] = [...(serials[targetId] || []), ...serials[sourceId]];
          delete serials[sourceId];
        }
        await trx('mfg_assemblies').where({ id: a.id }).update({ pending_details: JSON.stringify({ ...p, componentOverrides: overrides, componentSerials: serials }) });
        affectedAssemblyIds.add(a.id);
      }

      // 5) "Not duplicates" dismissals that involve the source no longer apply.
      if (tables.has('inv_item_duplicate_dismissals')) {
        await trx('inv_item_duplicate_dismissals').where({ item_a_id: sourceId }).orWhere({ item_b_id: sourceId }).delete();
      }

      // 6) Target: keep its code/name/settings, add a note, recompute stock +
      //    average cost from the (now combined) lots. ("Sold" is calculated
      //    from the moved sale/Outward/return rows, so nothing to add here.)
      await trx('inv_items').where({ id: targetId }).update({
        notes: target.notes ? `${target.notes}\n${note}` : note,
        updated_at: new Date(),
      });
      await recomputeItemStock(trx, targetId);

      // 7) Nothing points at the source any more — delete it.
      await trx('inv_items').where({ id: sourceId }).delete();
    });

    console.info(`[inventory] item merge: ${sourceId} (${itemLabel(source)}) -> ${targetId} (${itemLabel(target)}) by user=${who.userId || 'unknown'} company=${req.company?.slug} at ${new Date().toISOString()}: moved=${JSON.stringify(moved)} clashes=${plan.clashes.length}`);

    // Refresh everything that shows these rows.
    const io = req.io.to(req.company.slug);
    const savedTarget = await req.db('inv_items').where({ id: targetId }).first();
    io.emit('inv:item_deleted', { id: sourceId });
    io.emit('inv:item_updated', await mapItemWithUsage(req, savedTarget));
    io.emit('inv:item_merged', { sourceId, targetId, bomIds: [...affectedBomIds], purchaseIds: [...affectedPurchaseIds], assemblyIds: [...affectedAssemblyIds] });
    for (const ids of mergeChunks([...affectedPurchaseIds])) {
      for (const p of await req.db('inv_purchases').whereIn('id', ids)) io.emit('inv:purchase_updated', mapPurchase(p));
    }
    for (const ids of mergeChunks([...affectedBomIds])) {
      for (const b of await req.db('mfg_boms').whereIn('id', ids)) {
        io.emit('mfg:bom_updated', { id: b.id, name: b.name, productItemId: b.product_item_id, notes: b.notes, createdAt: b.created_at, updatedAt: b.updated_at });
      }
    }
    for (const ids of mergeChunks([...affectedAssemblyIds])) {
      for (const a of await req.db('mfg_assemblies').whereIn('id', ids)) io.emit('mfg:assembly_updated', mapAssembly(a));
    }

    res.json({
      merged: true,
      sourceId,
      target: await mapItemWithUsage(req, savedTarget),
      counts: plan.counts,
      stockAfterMerge: Number(savedTarget.stock || 0),
      moved: ITEM_REFERENCES.filter((r) => moved[r.table]).map((r) => ({ key: r.key, table: r.table, label: r.label, count: moved[r.table] })),
      clashes: plan.clashes,
      warnings: plan.warnings,
      note,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/items/:id/lots', async (req, res) => {
  try {
    const rows = await req.db('inv_stock_lots')
      .where({ item_id: req.params.id })
      .orderBy('received_date', 'asc').orderBy('created_at', 'asc');
    res.json(rows.map(l => ({
      id: l.id, lotRef: l.lot_ref, vendorId: l.vendor_id,
      purchaseItemId: l.purchase_item_id,
      quantityReceived: Number(l.quantity_received),
      quantityRemaining: Number(l.quantity_remaining),
      unitCost: Number(l.unit_cost),
      receivedDate: l.received_date, source: l.source, notes: l.notes,
      invoiceNumber: l.invoice_number || null,
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/items/:id/adjust-stock', async (req, res) => {
  try {
    const { delta, reason, unitCost, lotRef } = req.body;
    if (delta == null || isNaN(Number(delta)) || Number(delta) === 0) {
      return res.status(400).json({ error: 'delta is required and must be a non-zero number' });
    }
    const item = await req.db('inv_items').where({ id: req.params.id }).first();
    if (!item) return res.status(404).json({ error: 'Item not found' });

    if (Number(delta) > 0) {
      await createLot(req.db, {
        itemId: req.params.id, lotRef: lotRef || null, quantity: Number(delta),
        unitCost: unitCost != null ? Number(unitCost) : (item.avg_cost || 0),
        source: 'manual', notes: reason || null,
      });
    } else {
      await consumeStockFIFO(req.db, req.params.id, Math.abs(Number(delta)));
    }
    await req.db('inv_stock_adjustments').insert({
      id: 'adj_' + Date.now(), item_id: req.params.id,
      delta, reason: reason || null, created_by: req.user?.userId || null,
    });
    await recomputeItemStock(req.db, req.params.id);
    const saved = await req.db('inv_items').where({ id: req.params.id }).first();
    req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, saved));
    // A positive adjustment means more of this item is now on the shelf —
    // an on-hold Manufacturing assembly waiting on this exact component may
    // now be buildable. A negative one only ever makes a shortage worse, so
    // never helps an on-hold assembly and is skipped.
    if (Number(delta) > 0) req.io.to(req.company.slug).emit('mfg:assemblies_stock_changed', { itemId: req.params.id });
    res.json(await mapItemWithUsage(req, saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// "Inward Outward" — OUTWARD side: stock LEAVING for a customer (e.g. a
// manual replacement part sent out), deducted immediately. customerId is
// optional so this endpoint still covers the older plain internal-
// consumption issue case unchanged. See /items/:id/receive-from-customer
// just below for the separate INWARD (stock coming back) side.
router.post('/items/:id/issue', async (req, res) => {
  try {
    const { quantity, details, issueDate, customerId } = req.body;
    if (quantity == null || Number(quantity) <= 0) {
      return res.status(400).json({ error: 'quantity is required and must be positive' });
    }
    const invoiceNumber = typeof req.body.invoiceNumber === 'string' ? req.body.invoiceNumber.trim() : '';
    if (invoiceNumber.length > 100) return res.status(400).json({ error: 'Invoice number must be 100 characters or fewer.' });
    const item = await req.db('inv_items').where({ id: req.params.id }).first();
    if (!item) return res.status(404).json({ error: 'Item not found' });

    // customerId is optional — this same endpoint covers both a plain
    // internal-consumption issue and the "Inward Outward" manual
    // replacement-part-to-customer case. Snapshotting the name (not just the
    // id) keeps the issue history readable even if the customer is later
    // renamed/deleted.
    let customerName = null;
    if (customerId) {
      const customer = await req.db('customers').where({ id: customerId }).first();
      if (!customer) return res.status(400).json({ error: 'Customer not found' });
      customerName = customer.name;
    }

    const consumed = await consumeStockFIFO(req.db, req.params.id, Number(quantity));
    const issueId = 'iss_' + Date.now();
    await req.db('inv_stock_issues').insert({
      id: issueId, item_id: req.params.id, quantity,
      issue_date: issueDate || new Date(), details: details || null,
      customer_id: customerId || null, customer_name: customerName,
      invoice_number: invoiceNumber || null,
      created_by: req.user?.userId || null,
    });
    for (const c of consumed) {
      await req.db('inv_stock_issue_lots').insert({
        id: 'isl_' + Date.now() + Math.random().toString(36).slice(2, 6),
        issue_id: issueId, lot_id: c.lotId, quantity: c.quantityConsumed,
      });
    }
    await recomputeItemStock(req.db, req.params.id);
    const saved = await req.db('inv_items').where({ id: req.params.id }).first();
    req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, saved));
    res.json({ issueId, consumed, item: await mapItemWithUsage(req, saved) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Issue history — covers both plain internal-consumption issues and
// customer-attributed "Inward Outward" issues (customerId present). No
// GET existed on this table before; filters mirror the common history-view
// needs (by item, by customer, by date range).
router.get('/issues', async (req, res) => {
  try {
    let q = req.db('inv_stock_issues');
    if (req.query.itemId) q = q.where({ item_id: req.query.itemId });
    if (req.query.customerId) q = q.where({ customer_id: req.query.customerId });
    if (req.query.dateFrom) q = q.where('issue_date', '>=', req.query.dateFrom);
    if (req.query.dateTo) q = q.where('issue_date', '<=', req.query.dateTo);
    if (req.query.invoiceNumber) q = q.where('invoice_number', 'like', `%${req.query.invoiceNumber}%`);
    const rows = await q.orderBy('issue_date', 'desc').orderBy('created_at', 'desc');
    const itemIds = [...new Set(rows.map(r => r.item_id))];
    const items = itemIds.length ? await req.db('inv_items').whereIn('id', itemIds) : [];
    const itemById = new Map(items.map(i => [i.id, i]));
    res.json(rows.map(r => mapIssueRow(r, itemById.get(r.item_id))));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// One Outward row as GET /issues and PATCH /issues/:id return it.
function mapIssueRow(r, item) {
  return {
    id: r.id, batchId: r.batch_id, itemId: r.item_id, itemName: item?.name || null,
    itemCode: item?.item_code || null,
    quantity: Number(r.quantity), issueDate: r.issue_date, details: r.details,
    customerId: r.customer_id, customerName: r.customer_name,
    invoiceNumber: r.invoice_number || null,
    createdBy: r.created_by, createdAt: r.created_at,
  };
}

// One Inward row as GET /returns and PATCH /returns/:id return it. `lot` is
// its stock lot (for unitCost); lot costs are stored in the base currency.
function mapReturnRow(r, item, lot) {
  const unitCost = lot && lot.unit_cost != null ? Number(lot.unit_cost) : null;
  return {
    id: r.id, batchId: r.batch_id, itemId: r.item_id, itemName: item?.name || null,
    itemCode: item?.item_code || null,
    quantity: Number(r.quantity), returnDate: r.return_date, details: r.details,
    customerId: r.customer_id, customerName: r.customer_name,
    vendorId: r.vendor_id, vendorName: r.vendor_name,
    invoiceNumber: r.invoice_number || null,
    createdBy: r.created_by, createdAt: r.created_at,
    unitCost,
    totalCost: unitCost != null ? Math.round(Number(r.quantity) * unitCost * 100) / 100 : null,
    currency: BASE_CURRENCY,
  };
}

// Outward, multi-item: one customer, one submission, several items in one
// go — each line still consumes stock independently (FIFO against that
// item's own lots) and gets its own inv_stock_issues row, but all the rows
// from one submission share a batch_id so the history view can group them
// as a single transaction. Fails the WHOLE batch before touching any stock
// if any line is invalid (bad item/qty) or the customer id doesn't exist —
// never partially issues some lines and not others.
router.post('/items/issue-batch', async (req, res) => {
  try {
    const { customerId, issueDate, details, lines } = req.body;
    if (!Array.isArray(lines) || !lines.length) {
      return res.status(400).json({ error: 'At least one line item is required' });
    }
    const invoiceNumber = typeof req.body.invoiceNumber === 'string' ? req.body.invoiceNumber.trim() : '';
    if (invoiceNumber.length > 100) return res.status(400).json({ error: 'Invoice number must be 100 characters or fewer.' });
    for (const line of lines) {
      if (!line.itemId || line.quantity == null || Number(line.quantity) <= 0) {
        return res.status(400).json({ error: 'Each line needs a valid itemId and a positive quantity' });
      }
    }
    let customerName = null;
    if (customerId) {
      const customer = await req.db('customers').where({ id: customerId }).first();
      if (!customer) return res.status(400).json({ error: 'Customer not found' });
      customerName = customer.name;
    }
    for (const line of lines) {
      const item = await req.db('inv_items').where({ id: line.itemId }).first();
      if (!item) return res.status(400).json({ error: `Item not found: ${line.itemId}` });
    }

    const batchId = 'issb_' + Date.now();
    const results = [];
    for (const line of lines) {
      const consumed = await consumeStockFIFO(req.db, line.itemId, Number(line.quantity));
      const issueId = 'iss_' + Date.now() + Math.random().toString(36).slice(2, 6);
      await req.db('inv_stock_issues').insert({
        id: issueId, batch_id: batchId, item_id: line.itemId, quantity: line.quantity,
        issue_date: issueDate || new Date(), details: details || null,
        customer_id: customerId || null, customer_name: customerName,
        invoice_number: invoiceNumber || null,
        created_by: req.user?.userId || null,
      });
      for (const c of consumed) {
        await req.db('inv_stock_issue_lots').insert({
          id: 'isl_' + Date.now() + Math.random().toString(36).slice(2, 6),
          issue_id: issueId, lot_id: c.lotId, quantity: c.quantityConsumed,
        });
      }
      await recomputeItemStock(req.db, line.itemId);
      const saved = await req.db('inv_items').where({ id: line.itemId }).first();
      req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, saved));
      results.push({ issueId, itemId: line.itemId, consumed, item: await mapItemWithUsage(req, saved) });
    }
    res.json({ batchId, results });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// "Inward Outward" — INWARD side: stock coming BACK from a customer (e.g. a
// returned/replaced part), added back to real stock immediately. A separate
// endpoint/table from Outward's /issue+inv_stock_issues on purpose — these
// are two distinct forms in the UI, not one form with a signed quantity.
// Creates a real new stock lot (source: 'customer_return') so the returned
// quantity becomes normal, FIFO-consumable stock again, not a separate pool.
router.post('/items/:id/receive-from-customer', async (req, res) => {
  try {
    const { quantity, details, returnDate, customerId, vendorId, unitCost } = req.body;
    if (quantity == null || Number(quantity) <= 0) {
      return res.status(400).json({ error: 'quantity is required and must be positive' });
    }
    if (!customerId && !vendorId) {
      return res.status(400).json({ error: 'Select a customer or a vendor' });
    }
    const invoiceNumber = typeof req.body.invoiceNumber === 'string' ? req.body.invoiceNumber.trim() : '';
    if (invoiceNumber.length > 100) return res.status(400).json({ error: 'Invoice number must be 100 characters or fewer.' });
    const item = await req.db('inv_items').where({ id: req.params.id }).first();
    if (!item) return res.status(404).json({ error: 'Item not found' });

    let customerName = null;
    if (customerId) {
      const customer = await req.db('customers').where({ id: customerId }).first();
      if (!customer) return res.status(400).json({ error: 'Customer not found' });
      customerName = customer.name;
    }
    let vendorName = null;
    if (vendorId) {
      const vendor = await req.db('inv_vendors').where({ id: vendorId }).first();
      if (!vendor) return res.status(400).json({ error: 'Vendor not found' });
      vendorName = vendor.name;
    }

    const lotId = await createLot(req.db, {
      itemId: req.params.id, quantity: Number(quantity),
      unitCost: unitCost != null ? Number(unitCost) : (item.avg_cost || 0),
      receivedDate: returnDate || new Date(), source: 'customer_return',
      notes: details || null,
      invoiceNumber: invoiceNumber || null,
    });
    const returnId = 'ret_' + Date.now();
    await req.db('inv_stock_returns').insert({
      id: returnId, item_id: req.params.id, lot_id: lotId, quantity,
      return_date: returnDate || new Date(), details: details || null,
      customer_id: customerId || null, customer_name: customerName,
      vendor_id: vendorId || null, vendor_name: vendorName,
      invoice_number: invoiceNumber || null,
      created_by: req.user?.userId || null,
    });
    await recomputeItemStock(req.db, req.params.id);
    const saved = await req.db('inv_items').where({ id: req.params.id }).first();
    req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, saved));
    req.io.to(req.company.slug).emit('mfg:assemblies_stock_changed', { itemId: req.params.id });
    // Unit cost as actually stored on the new lot (same value GET /returns shows).
    const savedLot = await req.db('inv_stock_lots').where({ id: lotId }).select('unit_cost').first();
    const savedUnitCost = savedLot && savedLot.unit_cost != null ? Number(savedLot.unit_cost) : null;
    res.json({ returnId, lotId, unitCost: savedUnitCost, item: await mapItemWithUsage(req, saved) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Inward, multi-item: same shape as Outward's /items/issue-batch above — one
// customer, one submission, several items, each getting its own real stock
// lot + inv_stock_returns row, all sharing one batch_id. No unitCost field
// here either (same as the single-item endpoint above) — every line is
// valued at that item's own current average cost automatically.
router.post('/items/receive-from-customer-batch', async (req, res) => {
  try {
    const { customerId, vendorId, returnDate, details, lines } = req.body;
    if (!Array.isArray(lines) || !lines.length) {
      return res.status(400).json({ error: 'At least one line item is required' });
    }
    if (!customerId && !vendorId) {
      return res.status(400).json({ error: 'Select a customer or a vendor' });
    }
    const invoiceNumber = typeof req.body.invoiceNumber === 'string' ? req.body.invoiceNumber.trim() : '';
    if (invoiceNumber.length > 100) return res.status(400).json({ error: 'Invoice number must be 100 characters or fewer.' });
    for (const line of lines) {
      if (!line.itemId || line.quantity == null || Number(line.quantity) <= 0) {
        return res.status(400).json({ error: 'Each line needs a valid itemId and a positive quantity' });
      }
    }
    let customerName = null;
    if (customerId) {
      const customer = await req.db('customers').where({ id: customerId }).first();
      if (!customer) return res.status(400).json({ error: 'Customer not found' });
      customerName = customer.name;
    }
    let vendorName = null;
    if (vendorId) {
      const vendor = await req.db('inv_vendors').where({ id: vendorId }).first();
      if (!vendor) return res.status(400).json({ error: 'Vendor not found' });
      vendorName = vendor.name;
    }
    const itemsById = new Map();
    for (const line of lines) {
      const item = await req.db('inv_items').where({ id: line.itemId }).first();
      if (!item) return res.status(400).json({ error: `Item not found: ${line.itemId}` });
      itemsById.set(line.itemId, item);
    }

    const batchId = 'retb_' + Date.now();
    const results = [];
    for (const line of lines) {
      const item = itemsById.get(line.itemId);
      const lotId = await createLot(req.db, {
        itemId: line.itemId, quantity: Number(line.quantity),
        unitCost: item.avg_cost || 0,
        receivedDate: returnDate || new Date(), source: 'customer_return',
        notes: details || null,
        invoiceNumber: invoiceNumber || null,
      });
      const returnId = 'ret_' + Date.now() + Math.random().toString(36).slice(2, 6);
      await req.db('inv_stock_returns').insert({
        id: returnId, batch_id: batchId, item_id: line.itemId, lot_id: lotId, quantity: line.quantity,
        return_date: returnDate || new Date(), details: details || null,
        customer_id: customerId || null, customer_name: customerName,
        vendor_id: vendorId || null, vendor_name: vendorName,
        invoice_number: invoiceNumber || null,
        created_by: req.user?.userId || null,
      });
      await recomputeItemStock(req.db, line.itemId);
      const saved = await req.db('inv_items').where({ id: line.itemId }).first();
      req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, saved));
      results.push({ returnId, lotId, itemId: line.itemId, item: await mapItemWithUsage(req, saved) });
    }
    // Unit cost as actually stored on each new lot (same value GET /returns
    // shows) — one query for the whole batch.
    const batchLots = await req.db('inv_stock_lots').whereIn('id', results.map(r => r.lotId)).select('id', 'unit_cost');
    const costByLot = new Map(batchLots.map(l => [l.id, l.unit_cost != null ? Number(l.unit_cost) : null]));
    for (const r of results) r.unitCost = costByLot.has(r.lotId) ? costByLot.get(r.lotId) : null;
    for (const itemId of new Set(lines.map((l) => l.itemId))) {
      req.io.to(req.company.slug).emit('mfg:assemblies_stock_changed', { itemId });
    }
    res.json({ batchId, results });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Inward (customer-return) history — same filter shape as /issues (Outward).
router.get('/returns', async (req, res) => {
  try {
    let q = req.db('inv_stock_returns');
    if (req.query.itemId) q = q.where({ item_id: req.query.itemId });
    if (req.query.customerId) q = q.where({ customer_id: req.query.customerId });
    if (req.query.vendorId) q = q.where({ vendor_id: req.query.vendorId });
    if (req.query.dateFrom) q = q.where('return_date', '>=', req.query.dateFrom);
    if (req.query.dateTo) q = q.where('return_date', '<=', req.query.dateTo);
    if (req.query.invoiceNumber) q = q.where('invoice_number', 'like', `%${req.query.invoiceNumber}%`);
    const rows = await q.orderBy('return_date', 'desc').orderBy('created_at', 'desc');
    const itemIds = [...new Set(rows.map(r => r.item_id))];
    const items = itemIds.length ? await req.db('inv_items').whereIn('id', itemIds) : [];
    const itemById = new Map(items.map(i => [i.id, i]));
    // Unit cost of each Inward = its stock lot's unit_cost, loaded for all
    // rows at once (chunked to stay under SQL Server's 2100-parameter limit).
    // inv_stock_lots has no currency column — lot costs are always stored in
    // the base currency — so currency is BASE_CURRENCY.
    const lotIds = [...new Set(rows.map(r => r.lot_id).filter(Boolean))];
    const lotById = new Map();
    for (let i = 0; i < lotIds.length; i += 1000) {
      const lots = await req.db('inv_stock_lots').whereIn('id', lotIds.slice(i, i + 1000)).select('id', 'unit_cost');
      for (const l of lots) lotById.set(l.id, l);
    }
    res.json(rows.map(r => mapReturnRow(r, itemById.get(r.item_id), r.lot_id ? lotById.get(r.lot_id) : null)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE a single Outward transaction line (one inv_stock_issues row — a
// standalone single-item issue, or one line within a multi-item batch).
// For deleting a WHOLE multi-item batch together, use the /issues/batch/:id
// route below instead — this one only ever touches the one row named.
router.delete('/issues/:id', async (req, res) => {
  try {
    const issue = await req.db('inv_stock_issues').where({ id: req.params.id }).first();
    if (!issue) return res.status(404).json({ error: 'Transaction not found' });
    await reverseIssues(req.db, [issue]);
    const saved = await req.db('inv_items').where({ id: issue.item_id }).first();
    req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, saved));
    req.io.to(req.company.slug).emit('inv:issue_deleted', { id: issue.id, batchId: issue.batch_id });
    res.json({ success: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// DELETE a whole multi-item Outward transaction (every inv_stock_issues row
// sharing one batch_id from a single issue-batch submission) — all lines
// reversed together in one DB transaction, per requirement 6 (no partial
// updates): either every line's stock is restored and every row removed,
// or (on any single line failing its safety check) nothing is.
router.delete('/issues/batch/:batchId', async (req, res) => {
  try {
    const issues = await req.db('inv_stock_issues').where({ batch_id: req.params.batchId });
    if (!issues.length) return res.status(404).json({ error: 'Transaction not found' });
    const touchedItemIds = await reverseIssues(req.db, issues);
    for (const itemId of touchedItemIds) {
      const saved = await req.db('inv_items').where({ id: itemId }).first();
      req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, saved));
    }
    req.io.to(req.company.slug).emit('inv:issue_deleted', { batchId: req.params.batchId });
    res.json({ success: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// DELETE a single Inward transaction line (one inv_stock_returns row).
// See /returns/batch/:id below for deleting a whole multi-item batch.
router.delete('/returns/:id', async (req, res) => {
  try {
    const ret = await req.db('inv_stock_returns').where({ id: req.params.id }).first();
    if (!ret) return res.status(404).json({ error: 'Transaction not found' });
    await reverseReturns(req.db, [ret]);
    const saved = await req.db('inv_items').where({ id: ret.item_id }).first();
    req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, saved));
    req.io.to(req.company.slug).emit('inv:return_deleted', { id: ret.id, batchId: ret.batch_id });
    res.json({ success: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// DELETE a whole multi-item Inward transaction (every inv_stock_returns row
// sharing one batch_id) — same all-or-nothing guarantee as the Outward
// batch delete above.
router.delete('/returns/batch/:batchId', async (req, res) => {
  try {
    const returns = await req.db('inv_stock_returns').where({ batch_id: req.params.batchId });
    if (!returns.length) return res.status(404).json({ error: 'Transaction not found' });
    const touchedItemIds = await reverseReturns(req.db, returns);
    for (const itemId of touchedItemIds) {
      const saved = await req.db('inv_items').where({ id: itemId }).first();
      req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, saved));
    }
    req.io.to(req.company.slug).emit('inv:return_deleted', { batchId: req.params.batchId });
    res.json({ success: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ── Edit Inward / Outward transactions ────────────────────────────────────────
// PATCH /issues/:id (Outward) and PATCH /returns/:id (Inward). Only the fields
// present in the body change; null / '' clears an optional field. The item
// can't be changed. Anything touching stock runs in ONE transaction — on any
// error nothing changes. Inventory has no audit table, so each edit (field,
// old -> new, user) is written to the server log.

const TXN_ITEM_CHANGE_MSG = 'To change the item, delete this entry and record a new one';
const TXN_SERIAL_MSG = 'This item is serial-tracked, so its quantity can\'t be edited here (it would change which serial units are in stock). Delete this entry and record a new one instead. Date, customer, invoice number and details can still be edited.';
const txnError = (message, code, httpStatus = 400) => Object.assign(new Error(message), { httpStatus, code });
const fmtQty = (n) => Number(Number(n).toFixed(2));

// Transaction date: valid YYYY-MM-DD, at most 1 day ahead (timezones).
// Kept as the plain string for the DATE column — no timezone conversion.
function parseTxnDate(value, field) {
  const s = typeof value === 'string' ? value.trim() : '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const d = m && new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (!m || d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    return { error: `${field} must be a valid date in YYYY-MM-DD format.` };
  }
  const latest = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (s > latest) return { error: `${field} (${s}) cannot be in the future.` };
  return { date: s };
}

// Validates the fields both edit routes share. Returns { updates, error }.
async function validateTxnCommonFields(req, b, dateField, dateColumn) {
  const updates = {};
  if (b[dateField] !== undefined) {
    const p = parseTxnDate(b[dateField], dateField);
    if (p.error) return { error: p.error };
    updates[dateColumn] = p.date;
  }
  if (b.customerId !== undefined) {
    if (b.customerId) {
      const customer = await req.db('customers').where({ id: b.customerId }).first();
      if (!customer) return { error: 'Customer not found' };
      updates.customer_id = b.customerId;
      updates.customer_name = customer.name;
    } else {
      updates.customer_id = null;
      updates.customer_name = null;
    }
  }
  if (b.invoiceNumber !== undefined) {
    const inv = b.invoiceNumber == null ? '' : String(b.invoiceNumber).trim();
    if (inv.length > 100) return { error: 'Invoice number must be 100 characters or fewer.' };
    updates.invoice_number = inv || null;
  }
  if (b.details !== undefined) {
    const d = b.details == null ? '' : String(b.details).trim();
    if (d.length > 500) return { error: 'Details must be 500 characters or fewer.' };
    updates.details = d || null;
  }
  return { updates };
}

function logTxnEdit(req, kind, id, before, updates) {
  const changes = Object.keys(updates)
    .map((k) => {
      const oldV = before[k] instanceof Date ? toDateOnlyString(before[k]) : before[k];
      return { k, oldV: oldV ?? null, newV: updates[k] ?? null };
    })
    .filter((c) => String(c.oldV) !== String(c.newV))
    .map((c) => `${c.k}: ${JSON.stringify(c.oldV)} -> ${JSON.stringify(c.newV)}`);
  if (changes.length) {
    console.info(`[inventory] ${kind} ${id} edited by user=${req.user?.userId || 'unknown'} company=${req.company?.slug} at ${new Date().toISOString()}: ${changes.join('; ')}`);
  }
}

// PATCH /issues/:id — edit one Outward transaction line.
// Body (all optional): { issueDate, customerId, invoiceNumber, details, quantity }
router.patch('/issues/:id', async (req, res) => {
  try {
    const b = req.body || {};
    const issue = await req.db('inv_stock_issues').where({ id: req.params.id }).first();
    if (!issue) return res.status(404).json({ error: 'Transaction not found' });
    if (b.itemId !== undefined && b.itemId !== issue.item_id) {
      return res.status(400).json({ error: TXN_ITEM_CHANGE_MSG, code: 'ITEM_CHANGE_NOT_ALLOWED' });
    }
    if (b.vendorId) return res.status(400).json({ error: 'Outward transactions don\'t have a vendor.' });

    const { updates, error } = await validateTxnCommonFields(req, b, 'issueDate', 'issue_date');
    if (error) return res.status(400).json({ error });

    let newQty = null;
    if (b.quantity !== undefined) {
      const q = Number(b.quantity);
      if (b.quantity === null || b.quantity === '' || !Number.isFinite(q) || q <= 0) {
        return res.status(400).json({ error: 'quantity must be a positive number' });
      }
      if (Math.abs(q - Number(issue.quantity)) > QTY_EPSILON) newQty = q;
    }
    const item = await req.db('inv_items').where({ id: issue.item_id }).first();
    if (newQty != null && item?.serial_tracked) {
      return res.status(400).json({ error: TXN_SERIAL_MSG, code: 'SERIAL_TRACKED' });
    }

    try {
      await req.db.transaction(async (trx) => {
        if (newQty != null) {
          // Same as delete: put the original quantity back on its lots...
          await restoreIssueLots(trx, issue, 'edit');
          // ...then the same FIFO consumption as create, for the new quantity.
          const lots = await trx('inv_stock_lots').where({ item_id: issue.item_id }).andWhere('quantity_remaining', '>', 0);
          const available = lots.reduce((s, l) => s + Number(l.quantity_remaining), 0);
          if (available < newQty - QTY_EPSILON) {
            throw txnError(`Only ${fmtQty(available)} in stock`, 'INSUFFICIENT_STOCK');
          }
          const consumed = await consumeStockFIFO(trx, issue.item_id, newQty);
          for (const c of consumed) {
            await trx('inv_stock_issue_lots').insert({
              id: 'isl_' + Date.now() + Math.random().toString(36).slice(2, 6),
              issue_id: issue.id, lot_id: c.lotId, quantity: c.quantityConsumed,
            });
          }
          updates.quantity = newQty;
        }
        if (Object.keys(updates).length) await trx('inv_stock_issues').where({ id: issue.id }).update(updates);
        if (newQty != null) await recomputeItemStock(trx, issue.item_id);
      });
    } catch (e) {
      if (e.httpStatus) return res.status(e.httpStatus).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
      throw e;
    }

    logTxnEdit(req, 'outward', issue.id, issue, updates);
    const saved = await req.db('inv_stock_issues').where({ id: issue.id }).first();
    const savedItem = await req.db('inv_items').where({ id: issue.item_id }).first();
    const row = mapIssueRow(saved, savedItem);
    req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, savedItem));
    req.io.to(req.company.slug).emit('inv:issue_updated', row);
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /returns/:id — edit one Inward transaction line.
// Body (all optional): { returnDate, customerId, vendorId, invoiceNumber, details, quantity, unitCost }
router.patch('/returns/:id', async (req, res) => {
  try {
    const b = req.body || {};
    const ret = await req.db('inv_stock_returns').where({ id: req.params.id }).first();
    if (!ret) return res.status(404).json({ error: 'Transaction not found' });
    if (b.itemId !== undefined && b.itemId !== ret.item_id) {
      return res.status(400).json({ error: TXN_ITEM_CHANGE_MSG, code: 'ITEM_CHANGE_NOT_ALLOWED' });
    }

    const { updates, error } = await validateTxnCommonFields(req, b, 'returnDate', 'return_date');
    if (error) return res.status(400).json({ error });
    if (b.vendorId !== undefined) {
      if (b.vendorId) {
        const vendor = await req.db('inv_vendors').where({ id: b.vendorId }).first();
        if (!vendor) return res.status(400).json({ error: 'Vendor not found' });
        updates.vendor_id = b.vendorId;
        updates.vendor_name = vendor.name;
      } else {
        updates.vendor_id = null;
        updates.vendor_name = null;
      }
    }
    const finalCustomer = 'customer_id' in updates ? updates.customer_id : ret.customer_id;
    const finalVendor = 'vendor_id' in updates ? updates.vendor_id : ret.vendor_id;
    if (!finalCustomer && !finalVendor) return res.status(400).json({ error: 'Select a customer or a vendor' });

    let newQty = null;
    if (b.quantity !== undefined) {
      const q = Number(b.quantity);
      if (b.quantity === null || b.quantity === '' || !Number.isFinite(q) || q <= 0) {
        return res.status(400).json({ error: 'quantity must be a positive number' });
      }
      if (Math.abs(q - Number(ret.quantity)) > QTY_EPSILON) newQty = q;
    }
    let newUnitCost = null;
    if (b.unitCost !== undefined) {
      const c = Number(b.unitCost);
      if (b.unitCost === null || b.unitCost === '' || !Number.isFinite(c) || c < 0) {
        return res.status(400).json({ error: 'unitCost must be a number 0 or more' });
      }
      newUnitCost = c;
    }
    const item = await req.db('inv_items').where({ id: ret.item_id }).first();
    if (newQty != null && item?.serial_tracked) {
      return res.status(400).json({ error: TXN_SERIAL_MSG, code: 'SERIAL_TRACKED' });
    }

    let unitCostChange = null; // { old, new } for the edit log, once committed
    try {
      await req.db.transaction(async (trx) => {
        const lot = ret.lot_id ? await trx('inv_stock_lots').where({ id: ret.lot_id }).first() : null;
        const lotUpdates = {};
        if (newQty != null || newUnitCost != null) {
          if (!lot) throw txnError('Cannot edit the quantity or unit cost — this transaction\'s stock lot no longer exists.', 'LOT_MISSING');
        }
        if (newQty != null) {
          const used = Number(lot.quantity_received) - Number(lot.quantity_remaining);
          if (newQty < used - QTY_EPSILON) {
            throw txnError(`${fmtQty(used)} of this stock has already been used, so the quantity can't be less than ${fmtQty(used)}`, 'QUANTITY_BELOW_USED');
          }
          lotUpdates.quantity_received = newQty;
          lotUpdates.quantity_remaining = newQty - used;
          updates.quantity = newQty;
        }
        if (newUnitCost != null && Math.abs(newUnitCost - Number(lot.unit_cost)) > QTY_EPSILON) {
          lotUpdates.unit_cost = newUnitCost;
        }
        // Fields create copied onto the lot.
        if (lot) {
          if ('return_date' in updates) lotUpdates.received_date = updates.return_date;
          if ('invoice_number' in updates) lotUpdates.invoice_number = updates.invoice_number;
          if ('details' in updates) lotUpdates.notes = updates.details;
        }
        if (Object.keys(updates).length) await trx('inv_stock_returns').where({ id: ret.id }).update(updates);
        if (Object.keys(lotUpdates).length) await trx('inv_stock_lots').where({ id: lot.id }).update(lotUpdates);
        if ('quantity_received' in lotUpdates || 'unit_cost' in lotUpdates) {
          await recomputeItemStock(trx, ret.item_id);
        }
        if ('unit_cost' in lotUpdates) unitCostChange = { old: Number(lot.unit_cost), new: lotUpdates.unit_cost };
      });
    } catch (e) {
      if (e.httpStatus) return res.status(e.httpStatus).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
      throw e;
    }

    logTxnEdit(req, 'inward', ret.id,
      { ...ret, ...(unitCostChange ? { unit_cost: unitCostChange.old } : {}) },
      { ...updates, ...(unitCostChange ? { unit_cost: unitCostChange.new } : {}) });
    const saved = await req.db('inv_stock_returns').where({ id: ret.id }).first();
    const savedItem = await req.db('inv_items').where({ id: ret.item_id }).first();
    const savedLot = saved.lot_id ? await req.db('inv_stock_lots').where({ id: saved.lot_id }).first() : null;
    const row = mapReturnRow(saved, savedItem, savedLot);
    req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, savedItem));
    req.io.to(req.company.slug).emit('inv:return_updated', row);
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Purchases ─────────────────────────────────────────────────────────────────

// Batched: for a set of purchase ids, every mfg_assembly_purchase_links row
// on them, enriched with the owning assembly's basic fields — used by both
// GET /purchases (list) and GET /purchases/all-items / GET /purchases/:id
// (per-line). A link whose assembly has since been hard-deleted is silently
// skipped (the link row itself is kept for history, per spec — there's just
// nothing left to show for it here).
async function fetchAssemblyLinksForPurchases(db, purchaseIds) {
  if (!purchaseIds.length) return [];
  const links = await db('mfg_assembly_purchase_links').whereIn('purchase_id', purchaseIds);
  if (!links.length) return [];
  const assemblyIds = [...new Set(links.map((l) => l.assembly_id))];
  const assemblies = await db('mfg_assemblies').whereIn('id', assemblyIds);
  const assemblyById = new Map(assemblies.map((a) => [a.id, a]));
  const onHold = assemblies.filter((a) => a.status === 'on_hold');
  const readyMap = await computeReadyToBuildMap(db, onHold);
  return links
    .filter((l) => assemblyById.has(l.assembly_id))
    .map((l) => {
      const asm = assemblyById.get(l.assembly_id);
      return {
        linkId: l.id, purchaseId: l.purchase_id, componentItemId: l.component_item_id,
        quantity: l.quantity != null ? Number(l.quantity) : null,
        assemblyId: asm.id, assemblyNumber: asm.assembly_number, assemblyName: asm.name,
        assemblyStatus: asm.status,
        readyToBuild: asm.status === 'on_hold' ? (readyMap.get(asm.id) ?? null) : null,
      };
    });
}

router.get('/purchases', async (req, res) => {
  try {
    let q = req.db('inv_purchases');
    if (req.query.status) q = q.where({ status: req.query.status });
    if (req.query.vendorId) q = q.where({ vendor_id: req.query.vendorId });
    // Latest PO at the top: descending by PO number (natural sort).
    const rows = sortByCode(await q, 'po_number', { descending: true });

    const enrichedLinks = await fetchAssemblyLinksForPurchases(req.db, rows.map((r) => r.id));
    const byPurchase = new Map();
    for (const l of enrichedLinks) {
      if (!byPurchase.has(l.purchaseId)) byPurchase.set(l.purchaseId, new Map());
      const byAssembly = byPurchase.get(l.purchaseId);
      if (!byAssembly.has(l.assemblyId)) {
        byAssembly.set(l.assemblyId, {
          assemblyId: l.assemblyId, assemblyNumber: l.assemblyNumber, name: l.assemblyName,
          status: l.assemblyStatus, readyToBuild: l.readyToBuild,
        });
      }
    }

    let result = rows.map((r) => ({
      ...mapPurchase(r),
      linkedAssemblies: [...(byPurchase.get(r.id)?.values() || [])],
    }));
    if (req.query.forAssemblies === 'true') result = result.filter((p) => p.linkedAssemblies.length > 0);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/:slug/inventory/purchases/all-items — bulk fetch every purchase's line
// items in ONE query, grouped by purchase_id. Used by the Purchases list page to
// populate its line-items cache in a single request instead of firing one fetch
// per purchase order (which, with hundreds/thousands of real POs, caused the list
// to visibly re-render/flicker repeatedly as each individual fetch resolved).
router.get('/purchases/all-items', async (req, res) => {
  try {
    const items = await req.db('inv_purchase_items');
    const purchaseIds = [...new Set(items.map((i) => i.purchase_id))];
    const enrichedLinks = await fetchAssemblyLinksForPurchases(req.db, purchaseIds);
    const linksByPurchaseAndItem = new Map();
    for (const l of enrichedLinks) {
      if (!l.componentItemId) continue;
      const key = `${l.purchaseId}|${l.componentItemId}`;
      if (!linksByPurchaseAndItem.has(key)) linksByPurchaseAndItem.set(key, []);
      linksByPurchaseAndItem.get(key).push({
        linkId: l.linkId, assemblyId: l.assemblyId, assemblyNumber: l.assemblyNumber,
        name: l.assemblyName, status: l.assemblyStatus, quantity: l.quantity,
      });
    }

    const byPurchase = {};
    for (const item of items) {
      if (!byPurchase[item.purchase_id]) byPurchase[item.purchase_id] = [];
      const key = `${item.purchase_id}|${item.item_id}`;
      byPurchase[item.purchase_id].push({
        ...mapPurchaseItem(item),
        assemblyLinks: linksByPurchaseAndItem.get(key) || [],
      });
    }
    res.json(byPurchase);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/:slug/inventory/purchases/summary — company-wide purchase spend,
// for the Ops Dashboard's "Total Spend" tile. Distinct from GET
// /items/summary's totalStockValue (current stock × avg cost — what's still
// on hand): this is the running total of money committed/spent across every
// purchase order ever placed, regardless of what's since been consumed or
// sold. Same delivered/ordered split and currency conversion as GET
// /vendors (see computePurchaseValueTotals above), just summed company-wide
// instead of grouped per vendor.
router.get('/purchases/summary', async (req, res) => {
  try {
    const { grandDelivered, grandOrdered } = await computePurchaseValueTotals(req.db);
    res.json({ totalSpend: grandDelivered, totalOrderedValue: grandOrdered, currency: BASE_CURRENCY, asOf: new Date() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/purchases/:id', async (req, res) => {
  try {
    const purchase = await req.db('inv_purchases').where({ id: req.params.id }).first();
    if (!purchase) return res.status(404).json({ error: 'Purchase not found' });
    const items = await req.db('inv_purchase_items').where({ purchase_id: req.params.id });

    const enrichedLinks = await fetchAssemblyLinksForPurchases(req.db, [req.params.id]);
    const linksByItem = new Map();
    for (const l of enrichedLinks) {
      if (!l.componentItemId) continue;
      if (!linksByItem.has(l.componentItemId)) linksByItem.set(l.componentItemId, []);
      linksByItem.get(l.componentItemId).push({
        linkId: l.linkId, assemblyId: l.assemblyId, assemblyNumber: l.assemblyNumber,
        name: l.assemblyName, status: l.assemblyStatus, quantity: l.quantity,
      });
    }

    res.json({
      ...mapPurchase(purchase),
      items: items.map((i) => ({ ...mapPurchaseItem(i), assemblyLinks: linksByItem.get(i.item_id) || [] })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// One purchase receipt (stock lot) for the Edit Purchase modal. unitCost is
// the INR landed unit cost; exchangeRate / originalCurrency /
// originalUnitCost are null for lots received before they were recorded.
const mapReceipt = (l) => ({
  lotId: l.id, lotRef: l.lot_ref, purchaseItemId: l.purchase_item_id, itemId: l.item_id,
  quantityReceived: Number(l.quantity_received),
  invoiceNumber: l.invoice_number || null,
  receivedDate: l.received_date, createdAt: l.created_at,
  unitCost: l.unit_cost != null ? Number(l.unit_cost) : null,
  exchangeRate: l.exchange_rate != null ? Number(l.exchange_rate) : null,
  originalCurrency: l.original_currency || null,
  originalUnitCost: l.original_unit_cost != null ? Number(l.original_unit_cost) : null,
  // This receipt's own freight/import (sql/patch_inv_stock_lots_receipt_charges.sql),
  // in BASE_CURRENCY (INR), same convention as unitCost — null when this lot
  // still uses the PO line's amortized share instead (received before this
  // feature, or nobody entered them for this receipt). originalFreightCost/
  // originalImportCharges are the same amounts in the PO's own currency,
  // before conversion — null for the same reason, or for a lot received
  // before original_freight_cost/original_import_charges were recorded.
  freightCost: l.freight_cost != null ? Number(l.freight_cost) : null,
  importCharges: l.import_charges != null ? Number(l.import_charges) : null,
  originalFreightCost: l.original_freight_cost != null ? Number(l.original_freight_cost) : null,
  originalImportCharges: l.original_import_charges != null ? Number(l.original_import_charges) : null,
});

// GET /purchases/:id/receipts — receipt history for a purchase: one row per
// stock lot created by /receive or /receive-lines (i.e. per line per
// delivery), each with the invoice number captured for that delivery.
router.get('/purchases/:id/receipts', async (req, res) => {
  try {
    const purchase = await req.db('inv_purchases').where({ id: req.params.id }).first();
    if (!purchase) return res.status(404).json({ error: 'Purchase not found' });
    const lines = await req.db('inv_purchase_items').where({ purchase_id: req.params.id });
    const lineIds = lines.map(l => l.id);
    const lots = lineIds.length
      ? await req.db('inv_stock_lots').whereIn('purchase_item_id', lineIds)
          .orderBy('received_date', 'asc').orderBy('created_at', 'asc')
      : [];
    res.json(lots.map(mapReceipt));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /purchases/:id/receipts/:lotId — correct one existing purchase
// receipt (stock lot). Body (at least one of):
//   { receivedDate: 'YYYY-MM-DD', invoiceNumber: '...', applyToSameInvoice: true }
// - receivedDate: if the purchase is fully received, its received_date is set
//   to the latest receipt date. The date string goes straight to the DATE
//   columns (no JS Date / timezone conversion).
// - invoiceNumber: trimmed, required, max 100. With applyToSameInvoice, every
//   receipt of this purchase that had the same old invoice number (the whole
//   delivery; compared trimmed, ignoring case) gets the new one. The
//   purchase's own invoice_number is updated too when it was that old number.
// - exchangeRate (foreign-currency purchases only): unit_cost becomes
//   original_unit_cost × new rate on this receipt — or, with
//   applyToSameInvoice, on every receipt of this purchase with the same (old)
//   invoice number — and the items' stock/average cost is recomputed. Lots
//   received before the rate was recorded get their original cost from the
//   purchase line (unit cost + freight/import share, in the PO currency).
//   A rate > 20% away from the automatic one gives a warning, never an error.
// - freightCost / importCharges (sql/patch_inv_stock_lots_receipt_charges.sql):
//   this ONE receipt's own freight/import, in the PO currency — unlike
//   exchangeRate, never broadcast to other receipts under applyToSameInvoice,
//   since each receipt's charges are its own invoice amount, not a rate that
//   applies uniformly across a shipment. original_unit_cost becomes the PO
//   line's unit cost plus (freightCost + importCharges) ÷ this lot's own
//   received quantity; unit_cost = that × this lot's exchange rate (its own,
//   if set, else the automatic rate for the PO's order date). The item's
//   stock/average cost is recomputed.
// Quantities, dates (unless receivedDate is sent) and stock levels never
// change. Inventory has no audit table, so each change (old, new, user) is
// written to the server log.
router.patch('/purchases/:id/receipts/:lotId', async (req, res) => {
  try {
    const purchase = await req.db('inv_purchases').where({ id: req.params.id }).first();
    if (!purchase) return res.status(404).json({ error: 'Purchase not found' });
    const b = req.body || {};
    const dateGiven = b.receivedDate !== undefined;
    const invoiceGiven = b.invoiceNumber !== undefined;
    const rateGiven = b.exchangeRate !== undefined;
    const freightGiven = b.freightCost !== undefined;
    const importGiven = b.importCharges !== undefined;
    if (!dateGiven && !invoiceGiven && !rateGiven && !freightGiven && !importGiven) {
      return res.status(400).json({ error: 'Send receivedDate, invoiceNumber, exchangeRate, freightCost and/or importCharges to change.', code: 'NOTHING_TO_UPDATE' });
    }
    let newRate = null;
    if (rateGiven) {
      if (isBaseCurrencyPurchase(purchase)) {
        return res.status(400).json({ error: `This purchase is in ${BASE_CURRENCY}, so its exchange rate is always 1.`, code: 'INVALID_EXCHANGE_RATE' });
      }
      const parsedRate = parseExchangeRate(b.exchangeRate);
      if (parsedRate.error) return res.status(400).json({ error: parsedRate.error, code: 'INVALID_EXCHANGE_RATE' });
      if (parsedRate.rate === null) return res.status(400).json({ error: 'Exchange rate cannot be empty.', code: 'INVALID_EXCHANGE_RATE' });
      if (!(await hasLotRateColumns(req))) return res.status(503).json({ error: RATE_COLUMNS_MISSING });
      newRate = parsedRate.rate;
    }
    let newFreight = null;
    let newImportCharges = null;
    if (freightGiven || importGiven) {
      if (!(await hasLotChargeColumns(req))) return res.status(503).json({ error: CHARGE_COLUMNS_MISSING });
      if (freightGiven) {
        const parsed = parseChargeAmount(b.freightCost, 'Freight charges');
        if (parsed.error) return res.status(400).json({ error: parsed.error, code: 'INVALID_FREIGHT_COST' });
        if (parsed.value === null) return res.status(400).json({ error: 'Freight charges cannot be empty.', code: 'INVALID_FREIGHT_COST' });
        newFreight = parsed.value;
      }
      if (importGiven) {
        const parsed = parseChargeAmount(b.importCharges, 'Import charges');
        if (parsed.error) return res.status(400).json({ error: parsed.error, code: 'INVALID_IMPORT_CHARGES' });
        if (parsed.value === null) return res.status(400).json({ error: 'Import charges cannot be empty.', code: 'INVALID_IMPORT_CHARGES' });
        newImportCharges = parsed.value;
      }
    }

    let newDate = null;
    if (dateGiven) {
      const parsedDate = parseReceivedDate(b.receivedDate, purchase);
      if (parsedDate.error) return res.status(400).json({ error: parsedDate.error, code: 'INVALID_RECEIVED_DATE' });
      if (!parsedDate.date) return res.status(400).json({ error: 'receivedDate is required (YYYY-MM-DD).', code: 'INVALID_RECEIVED_DATE' });
      newDate = parsedDate.date;
    }
    let newInvoice = null;
    if (invoiceGiven) {
      newInvoice = typeof b.invoiceNumber === 'string' || typeof b.invoiceNumber === 'number' ? String(b.invoiceNumber).trim() : '';
      if (!newInvoice) return res.status(400).json({ error: 'Invoice number cannot be empty.', code: 'INVALID_INVOICE_NUMBER' });
      if (newInvoice.length > 100) return res.status(400).json({ error: 'Invoice number must be 100 characters or fewer.', code: 'INVALID_INVOICE_NUMBER' });
    }

    // The lot must be a purchase receipt on one of THIS purchase's lines.
    const lot = await req.db('inv_stock_lots').where({ id: req.params.lotId }).first();
    const line = lot && lot.source === 'purchase' && lot.purchase_item_id
      ? await req.db('inv_purchase_items').where({ id: lot.purchase_item_id, purchase_id: purchase.id }).first()
      : null;
    if (!line) return res.status(404).json({ error: 'Receipt not found on this purchase' });

    const oldDate = toDateOnlyString(lot.received_date);
    const oldInvoice = lot.invoice_number ? String(lot.invoice_number).trim() : null;
    const sameInvoice = (v) => !!oldInvoice && String(v || '').trim().toLowerCase() === oldInvoice.toLowerCase();
    let invoiceLotIds = [];
    let purchaseInvoiceUpdated = false;

    // Exchange rate: which receipts (worked out from the OLD invoice number,
    // before any invoice change below), and the automatic rate to compare with.
    let rateLots = [];
    let rateWarningList = [];
    const rateItemIds = new Set();
    const oldRate = lot.exchange_rate != null ? Number(lot.exchange_rate) : null;
    if (newRate !== null) {
      const purchaseLines = await req.db('inv_purchase_items').where({ purchase_id: purchase.id });
      const lineById = new Map(purchaseLines.map((l) => [l.id, l]));
      if (b.applyToSameInvoice === true && oldInvoice) {
        const lots = await req.db('inv_stock_lots').whereIn('purchase_item_id', purchaseLines.map((l) => l.id)).andWhere({ source: 'purchase' });
        rateLots = lots.filter((l) => l.id === lot.id || sameInvoice(l.invoice_number));
      } else {
        rateLots = [lot];
      }
      rateLots = rateLots.map((l) => ({
        lot: l,
        original: l.original_unit_cost != null ? Number(l.original_unit_cost) : landedUnitCostInPoCurrency(lineById.get(l.purchase_item_id)),
        // PO-currency freight/import for this lot, if it has its own (not the
        // PO line's amortized share) — original_freight_cost/_import_charges
        // when recorded, else (a lot received before those columns existed)
        // freight_cost/import_charges itself, back when those columns still
        // held the PO-currency amount directly.
        originalFreightCost: l.original_freight_cost != null ? Number(l.original_freight_cost) : (l.freight_cost != null ? Number(l.freight_cost) : null),
        originalImportCharges: l.original_import_charges != null ? Number(l.original_import_charges) : (l.import_charges != null ? Number(l.import_charges) : null),
      }));
      let autoRate = null; let autoError = null;
      try { autoRate = await getHistoricalRate(purchase.currency, new Date(purchase.order_date)); } catch (e) { autoError = e; }
      rateWarningList = rateWarnings(purchase, newRate, autoRate, autoError);
    }

    // Freight/import charges: unlike exchangeRate, this never broadcasts to
    // other lots (see the function comment above) — only THIS receipt. The
    // new landed cost (PO currency) is the PO line's own unit cost plus
    // whichever of freight/import changed, keeping whatever wasn't sent as
    // this lot already had (0 if it predates the charges patch and never had
    // one). If exchangeRate was ALSO sent this call, that new rate is used
    // here instead of the lot's own — so one request can correct both
    // together consistently; otherwise the lot's own rate (or the automatic
    // one, for a lot received before rates were recorded) is used.
    let chargeUpdate = null;
    // PO-currency baseline for this lot, same fallback as rateLots above.
    const oldFreight = lot.original_freight_cost != null ? Number(lot.original_freight_cost) : (lot.freight_cost != null ? Number(lot.freight_cost) : null);
    const oldImportCharges = lot.original_import_charges != null ? Number(lot.original_import_charges) : (lot.import_charges != null ? Number(lot.import_charges) : null);
    if (newFreight !== null || newImportCharges !== null) {
      // newFreight/newImportCharges arrive in the PO's own currency (what the
      // invoice says); effectiveFreight/effectiveImportCharges stay in that
      // currency until converted below — freight_cost/import_charges on the
      // lot are always stored in BASE_CURRENCY (INR), same as unit_cost.
      const effectiveFreight = newFreight !== null ? newFreight : (oldFreight || 0);
      const effectiveImportCharges = newImportCharges !== null ? newImportCharges : (oldImportCharges || 0);
      const qty = Number(lot.quantity_received);
      let rate = newRate !== null ? newRate : (lot.exchange_rate != null ? Number(lot.exchange_rate) : null);
      if (rate === null) {
        if (isBaseCurrencyPurchase(purchase)) {
          rate = 1;
        } else {
          try { rate = await getHistoricalRate(purchase.currency, new Date(purchase.order_date)); }
          catch (e) {
            return res.status(502).json({
              error: `Couldn't price this receipt — it has no exchange rate on file and the automatic ${purchase.currency}->${BASE_CURRENCY} rate couldn't be fetched (${e.message}). Send exchangeRate along with this change.`,
              code: 'NO_RATE_FOR_CHARGES',
            });
          }
        }
      }
      const original = Number(line.unit_cost || 0) + (qty > 0 ? (effectiveFreight + effectiveImportCharges) / qty : 0);
      chargeUpdate = {
        freightCost: round2(effectiveFreight * rate), importCharges: round2(effectiveImportCharges * rate),
        originalFreightCost: effectiveFreight, originalImportCharges: effectiveImportCharges,
        original, rate,
      };
    }
    // When this same lot is also getting a charge update, that write already
    // folds in the (possibly new) rate — skip it here so the two writes don't
    // race each other inside the transaction below.
    const rateLotsToWrite = chargeUpdate ? rateLots.filter((r) => r.lot.id !== lot.id) : rateLots;

    await req.db.transaction(async (trx) => {
      if (newRate !== null) {
        // unit_cost = cost in the PO currency × new rate; quantities untouched.
        // A lot with its own freight/import (originalFreightCost/
        // originalImportCharges) gets those re-converted at the new rate too,
        // so freight_cost/import_charges (BASE_CURRENCY) never go stale after
        // a rate correction — original_freight_cost/_import_charges (the
        // PO-currency amount actually entered) don't change.
        for (const { lot: l, original, originalFreightCost, originalImportCharges } of rateLotsToWrite) {
          await trx('inv_stock_lots').where({ id: l.id }).update({
            unit_cost: original * newRate,
            exchange_rate: newRate,
            original_currency: (purchase.currency || BASE_CURRENCY).toUpperCase().slice(0, 3),
            original_unit_cost: round4(original),
            ...(originalFreightCost != null || originalImportCharges != null ? {
              freight_cost: round2((originalFreightCost || 0) * newRate),
              import_charges: round2((originalImportCharges || 0) * newRate),
              original_freight_cost: originalFreightCost || 0,
              original_import_charges: originalImportCharges || 0,
            } : {}),
          });
          rateItemIds.add(l.item_id);
        }
      }

      if (chargeUpdate) {
        await trx('inv_stock_lots').where({ id: lot.id }).update({
          freight_cost: chargeUpdate.freightCost,
          import_charges: chargeUpdate.importCharges,
          original_freight_cost: chargeUpdate.originalFreightCost,
          original_import_charges: chargeUpdate.originalImportCharges,
          unit_cost: chargeUpdate.original * chargeUpdate.rate,
          original_unit_cost: round4(chargeUpdate.original),
          ...(newRate !== null ? {
            exchange_rate: chargeUpdate.rate,
            original_currency: (purchase.currency || BASE_CURRENCY).toUpperCase().slice(0, 3),
          } : {}),
        });
        rateItemIds.add(lot.item_id);
      }
      for (const itemId of rateItemIds) await recomputeItemStock(trx, itemId); // average cost follows

      if (newInvoice !== null) {
        // This receipt, or — with applyToSameInvoice — every receipt of this
        // purchase that carried the same old invoice number.
        invoiceLotIds = [lot.id];
        if (b.applyToSameInvoice === true && oldInvoice) {
          const lineIds = (await trx('inv_purchase_items').where({ purchase_id: purchase.id })).map((l) => l.id);
          const lots = await trx('inv_stock_lots').whereIn('purchase_item_id', lineIds).andWhere({ source: 'purchase' }).select('id', 'invoice_number');
          invoiceLotIds = [...new Set([lot.id, ...lots.filter((l) => sameInvoice(l.invoice_number)).map((l) => l.id)])];
        }
        await trx('inv_stock_lots').whereIn('id', invoiceLotIds).update({ invoice_number: newInvoice });
        if (sameInvoice(purchase.invoice_number) && purchase.invoice_number !== newInvoice) {
          await trx('inv_purchases').where({ id: purchase.id }).update({ invoice_number: newInvoice, updated_at: new Date() });
          purchaseInvoiceUpdated = true;
        }
      }

      if (newDate === null) return;
      await trx('inv_stock_lots').where({ id: lot.id }).update({ received_date: newDate });

      if (purchase.status === 'received') {
        const lineIds = (await trx('inv_purchase_items').where({ purchase_id: purchase.id })).map((l) => l.id);
        const lots = await trx('inv_stock_lots').whereIn('purchase_item_id', lineIds)
          .andWhere({ source: 'purchase' }).select('received_date');
        const latest = lots.map((l) => toDateOnlyString(l.received_date)).filter(Boolean).sort().pop();
        if (latest) {
          await trx('inv_purchases').where({ id: purchase.id }).update({ received_date: latest, updated_at: new Date() });
        }
      }
    });

    const who = `by user=${req.user?.userId || 'unknown'} company=${req.company?.slug}`;
    if (newDate !== null) {
      console.info(`[inventory] receipt date changed: purchase=${purchase.id} (${purchase.po_number || '-'}) lot=${lot.id} ${oldDate} -> ${newDate} ${who}`);
    }
    if (newInvoice !== null) {
      console.info(`[inventory] receipt invoice number changed: purchase=${purchase.id} (${purchase.po_number || '-'}) `
        + `lots=${invoiceLotIds.join(',')} ${JSON.stringify(oldInvoice)} -> ${JSON.stringify(newInvoice)}`
        + `${purchaseInvoiceUpdated ? ' (purchase invoice number updated too)' : ''} ${who}`);
    }
    if (newRate !== null) {
      console.info(`[inventory] receipt exchange rate changed: purchase=${purchase.id} (${purchase.po_number || '-'}) ${purchase.currency} `
        + `lots=${rateLots.map((r) => `${r.lot.id}(${r.lot.exchange_rate ?? 'auto'}->${newRate}, unit_cost ${r.lot.unit_cost}->${round4(r.original * newRate)})`).join(',')} ${who}`);
    }
    if (chargeUpdate) {
      console.info(`[inventory] receipt freight/import changed: purchase=${purchase.id} (${purchase.po_number || '-'}) lot=${lot.id} `
        + `freight ${oldFreight ?? 'none'}->${chargeUpdate.freightCost}, import ${oldImportCharges ?? 'none'}->${chargeUpdate.importCharges}, `
        + `unit_cost ${lot.unit_cost}->${round4(chargeUpdate.original * chargeUpdate.rate)} ${who}`);
    }

    const saved = await req.db('inv_purchases').where({ id: purchase.id }).first();
    const savedLot = await req.db('inv_stock_lots').where({ id: lot.id }).first();
    req.io.to(req.company.slug).emit('inv:purchase_updated', mapPurchase(saved));
    for (const itemId of rateItemIds) {
      const savedItem = await req.db('inv_items').where({ id: itemId }).first();
      if (savedItem) req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, savedItem));
    }
    res.json({
      ...mapPurchase(saved),
      receipt: {
        ...mapReceipt(savedLot),
        previousReceivedDate: oldDate,
        previousInvoiceNumber: oldInvoice,
        previousExchangeRate: oldRate,
        previousFreightCost: oldFreight,
        previousImportCharges: oldImportCharges,
      },
      // Lots whose invoice number was set by this request ([] when only the date changed).
      updatedLotIds: invoiceLotIds,
      purchaseInvoiceUpdated,
      // Lots whose exchange rate / unit cost was recalculated ([] when the rate wasn't sent).
      exchangeRateLotIds: rateLots.map((r) => r.lot.id),
      // true when this receipt's own freight/import (and therefore its unit
      // cost) was just recalculated ([] would be misleading here — it's
      // always exactly this one lot, never broadcast — see the route comment).
      chargesUpdated: !!chargeUpdate,
      warnings: rateWarningList,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/purchases', async (req, res) => {
  try {
    const { poNumber, vendorId, orderDate, expectedDate, invoiceNumber, currency, notes, lines, assemblyLinks } = req.body;
    if (!Array.isArray(lines) || !lines.length) return res.status(400).json({ error: 'At least one line item is required' });
    if (!vendorId) return res.status(400).json({ error: 'vendorId is required' });
    const vendor = await req.db('inv_vendors').where({ id: vendorId }).first();
    if (!vendor) return res.status(400).json({ error: 'Vendor not found' });

    // Validate every requested assembly link BEFORE creating anything, so a
    // bad link (unknown assembly, not on hold, or a component that isn't
    // actually one of this PO's own lines) never leaves a half-created
    // purchase behind.
    const lineItemIds = new Set(lines.map((l) => l.itemId).filter(Boolean));
    const validatedLinks = [];
    if (Array.isArray(assemblyLinks) && assemblyLinks.length) {
      const assemblyIds = [...new Set(assemblyLinks.map((l) => l.assemblyId).filter(Boolean))];
      const assemblies = assemblyIds.length ? await req.db('mfg_assemblies').whereIn('id', assemblyIds) : [];
      const assemblyById = new Map(assemblies.map((a) => [a.id, a]));
      for (const link of assemblyLinks) {
        if (!link.assemblyId) return res.status(400).json({ error: 'Each assemblyLinks entry needs an assemblyId' });
        const asm = assemblyById.get(link.assemblyId);
        if (!asm) return res.status(400).json({ error: `Assembly not found: ${link.assemblyId}` });
        if (asm.status !== 'on_hold') {
          return res.status(400).json({ error: `Assembly ${asm.assembly_number || asm.id} is not on hold — only an on-hold assembly can be linked to a purchase.` });
        }
        if (link.componentItemId && !lineItemIds.has(link.componentItemId)) {
          return res.status(400).json({ error: `componentItemId ${link.componentItemId} is not one of this purchase's line items.` });
        }
        validatedLinks.push({ assemblyId: link.assemblyId, componentItemId: link.componentItemId || null, quantity: link.quantity != null ? Number(link.quantity) : null });
      }
    }

    const id = 'po_' + Date.now();
    const linkRows = validatedLinks.map((link) => ({
      id: 'mapl_' + Date.now() + Math.random().toString(36).slice(2, 6),
      assembly_id: link.assemblyId, purchase_id: id,
      component_item_id: link.componentItemId, quantity: link.quantity,
      created_by: req.user?.userId || null,
    }));

    await req.db.transaction(async (trx) => {
      await trx('inv_purchases').insert({
        id, po_number: poNumber || null, vendor_id: vendorId, status: 'pending',
        order_date: orderDate || new Date(), expected_date: expectedDate || null,
        invoice_number: invoiceNumber || null,
        // Defaults to the vendor's own currency, but selectable/overridable per
        // PO — the same vendor can still be paid in a different currency on a
        // given order.
        currency: currency || vendor.currency || 'INR',
        notes: notes || null, created_by: req.user?.userId || null,
      });
      for (const line of lines) {
        if (!line.itemId || !line.quantityOrdered) continue;
        await trx('inv_purchase_items').insert({
          id: 'poi_' + Date.now() + Math.random().toString(36).slice(2, 6),
          purchase_id: id, item_id: line.itemId,
          vendor_item_code: line.vendorItemCode || null,
          quantity_ordered: line.quantityOrdered,
          unit_cost: line.unitCost || 0,
          freight_cost: line.freightCost || 0,
          import_charges: line.importCharges || 0,
          lead_time_days: line.leadTimeDays || null,
        });
      }
      for (const row of linkRows) {
        await trx('mfg_assembly_purchase_links').insert(row);
      }
    });

    const saved = await req.db('inv_purchases').where({ id }).first();
    const items = await req.db('inv_purchase_items').where({ purchase_id: id });
    req.io.to(req.company.slug).emit('inv:purchase_created', mapPurchase(saved));
    for (const link of validatedLinks) {
      const savedAssembly = await req.db('mfg_assemblies').where({ id: link.assemblyId }).first();
      if (savedAssembly) req.io.to(req.company.slug).emit('mfg:assembly_updated', mapAssembly(savedAssembly));
    }
    res.json({ ...mapPurchase(saved), items: items.map(mapPurchaseItem), assemblyLinks: linkRows.map(mapAssemblyPurchaseLink) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Excel import for Purchases ──────────────────────────────────────────────
// The frontend reads the spreadsheet itself and sends plain JSON rows here —
// one row = one item line. Rows sharing the same (trimmed, case-insensitive)
// PO number are grouped into one purchase, same shape POST /purchases above
// already creates (status 'pending', no stock/lots/serial units touched —
// receiving still happens afterward through the normal /receive or
// /receive-lines flow, completely unchanged by this).
const IMPORT_MAX_ROWS = 2000;
const IMPORT_CONSISTENCY_FIELDS = ['vendorCode', 'purchaseDate', 'currency', 'invoiceNumber'];

function normalizePoNumber(v) {
  return String(v || '').trim().toLowerCase();
}

function parseImportDate(v) {
  if (v === undefined || v === null || v === '') return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
}

// Loose comparison key for item matching. Lookup/comparison only — never
// written back to the DB. In order:
//  1. Unicode NFC (so "Ö" typed as O + combining umlaut equals the single "Ö")
//  2. strip accents: decompose (NFD) and drop combining marks ("Ö" -> "O"),
//     plus a small map for letters that don't decompose (Ø, Ł, ß, Æ, Œ, ...)
//  3. drop the ®, ™ and © symbols
//  4. drop ALL whitespace, incl. non-breaking, narrow and zero-width spaces
//  5. lowercase
// e.g. "ÖLFLEX® UNIPLUS 1X1.5 BK" -> "olflexuniplus1x1.5bk"
const MATCH_CHAR_MAP = {
  'Ø': 'O', 'ø': 'o', 'Ł': 'L', 'ł': 'l', 'Đ': 'D', 'đ': 'd', 'Ð': 'D', 'ð': 'd',
  'Þ': 'Th', 'þ': 'th', 'ß': 'ss', 'ẞ': 'SS', 'Æ': 'AE', 'æ': 'ae', 'Œ': 'OE', 'œ': 'oe', 'ı': 'i',
};
function normalizeForMatch(v) {
  return String(v ?? '')
    .normalize('NFC')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[ØøŁłĐđÐðÞþßẞÆæŒœı]/g, (ch) => MATCH_CHAR_MAP[ch])
    .replace(/[®™©]/g, '')
    .replace(/[\s\u00A0\u1680\u2000-\u200D\u2028\u2029\u202F\u205F\u2060\u3000\uFEFF]/g, '')
    .toLowerCase();
}

// Levenshtein distance that gives up early (returns max + 1) once a whole
// row exceeds `max` — only used to rank "Did you mean" suggestions, so far-off
// items are skipped cheaply.
function boundedLevenshtein(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

// Closeness score (0..1) of one normalized ERP value to the normalized Excel
// key. Two tiers so ranking and score always agree:
//  - the ERP value STARTS WITH the Excel value: 0.9..1.0 (1.0 = identical;
//    the more of the ERP value the Excel value covers, the higher)
//  - anything else: 0..0.89, from edit distance (1 - distance / longer length)
// `minScore` lets far-off values bail out of the edit-distance step early.
const PREFIX_TIER = 0.9;
const OTHER_TIER_MAX = 0.89;
function matchScore(key, norm, minScore = 0) {
  if (!key || !norm) return 0;
  if (norm.startsWith(key)) return PREFIX_TIER + (1 - PREFIX_TIER) * (key.length / norm.length);
  if (minScore >= OTHER_TIER_MAX) return 0;
  const longer = Math.max(key.length, norm.length);
  // score >= minScore  <=>  distance <= longer * (1 - minScore / OTHER_TIER_MAX)
  const maxDist = Math.floor(longer * (1 - minScore / OTHER_TIER_MAX));
  const d = boundedLevenshtein(key, norm, maxDist);
  if (d > maxDist) return 0;
  return OTHER_TIER_MAX * (1 - d / longer);
}

// Up to `limit` existing records closest to `raw`, best first, comparing the
// normalized values of `fields` (e.g. code, name, display name). Each result:
// { id, code, name, score, matchedValue } — score rounded to 2 decimals.
function closestRecords(raw, records, { codeColumn, fields }, limit = 3) {
  const key = normalizeForMatch(raw);
  const best = []; // sorted by score descending, length <= limit
  for (const rec of records) {
    let recBest = null;
    for (const f of fields) {
      const value = rec[f];
      if (!value) continue;
      const floor = Math.max(best.length < limit ? 0 : best[best.length - 1].score, recBest ? recBest.score : 0);
      const score = matchScore(key, normalizeForMatch(value), floor);
      if (score > 0 && score > floor) recBest = { score, value };
    }
    if (!recBest) continue;
    best.push({ rec, score: recBest.score, matchedValue: recBest.value });
    best.sort((x, y) => y.score - x.score);
    if (best.length > limit) best.pop();
  }
  return best.map((b) => ({
    id: b.rec.id,
    code: b.rec[codeColumn] || null,
    name: b.rec.name || null,
    score: Math.round(b.score * 100) / 100,
    matchedValue: b.matchedValue,
  }));
}

// "Did you mean" label used in the error message text: the code, plus the
// matched name in brackets when the name (not the code) was the closer match.
function suggestionLabel(s) {
  return s.code && s.matchedValue !== s.code ? `${s.code} (${s.matchedValue})` : s.matchedValue;
}

// Structured form returned on the error object (no internal fields).
const publicSuggestion = ({ id, code, name, score }) => ({ id, code, name, score });

// Same SQL Server unique-constraint/unique-index violation signal already
// used in sitara.js's isUniqueViolation — duplicated locally (a one-line,
// driver-shape check, not worth cross-file coupling for) rather than
// imported from there. inv_purchases has no unique index on po_number YET
// (a separate, still-pending change) — this exists so the code is already
// correct the day that index does land, at zero cost today; until then the
// real (narrow) duplicate-race guard is the fresh SELECT re-check done
// inside the transaction below, immediately before each insert.
function isImportUniqueViolation(e) {
  const num = e?.number ?? e?.originalError?.info?.number ?? e?.code;
  return num === 2601 || num === 2627;
}

router.post('/purchases/import', async (req, res) => {
  try {
    const dryRun = !!req.body.dryRun;
    const rows = Array.isArray(req.body.rows) ? req.body.rows : null;
    if (!rows || !rows.length) return res.status(400).json({ error: 'rows is required and must be a non-empty array' });
    if (rows.length > IMPORT_MAX_ROWS) {
      return res.status(400).json({ error: `Cannot import more than ${IMPORT_MAX_ROWS} rows in one file.` });
    }

    const errors = [];
    const addError = (rowNumber, column, message, extra) => errors.push({ rowNumber, column, message, ...extra });
    const warnings = [];
    const addWarning = (rowNumber, column, message) => warnings.push({ rowNumber, column, message });

    // ── Per-row field validation (collects every error, never stops early) ──
    for (const row of rows) {
      const rn = row.rowNumber;
      if (!row.poNumber || !String(row.poNumber).trim()) addError(rn, 'poNumber', 'PO number is required');
      if (!row.vendorCode || !String(row.vendorCode).trim()) addError(rn, 'vendorCode', 'Vendor code is required');
      if (!parseImportDate(row.purchaseDate)) addError(rn, 'purchaseDate', 'A valid purchase date is required');
      if (row.currency !== undefined && row.currency !== null && String(row.currency).trim() !== ''
        && !/^[A-Za-z]{3}$/.test(String(row.currency).trim())) {
        addError(rn, 'currency', 'Currency must be a 3-letter code');
      }
      if (!row.itemCode || !String(row.itemCode).trim()) addError(rn, 'itemCode', 'Item code is required');
      if (row.quantity == null || isNaN(Number(row.quantity)) || Number(row.quantity) <= 0) {
        addError(rn, 'quantity', 'Quantity is required and must be greater than 0');
      }
      if (row.unitCost == null || isNaN(Number(row.unitCost)) || Number(row.unitCost) < 0) {
        addError(rn, 'unitCost', 'Unit cost is required and must be 0 or more');
      }
      if (row.leadTimeDays !== undefined && row.leadTimeDays !== null && row.leadTimeDays !== '') {
        const lt = Number(row.leadTimeDays);
        if (isNaN(lt) || lt < 0 || !Number.isInteger(lt)) addError(rn, 'leadTimeDays', 'Lead time days must be a whole number 0 or more');
      }
      if (row.freightCharges !== undefined && row.freightCharges !== null && row.freightCharges !== ''
        && (isNaN(Number(row.freightCharges)) || Number(row.freightCharges) < 0)) {
        addError(rn, 'freightCharges', 'Freight charges must be 0 or more');
      }
      if (row.importCharges !== undefined && row.importCharges !== null && row.importCharges !== ''
        && (isNaN(Number(row.importCharges)) || Number(row.importCharges) < 0)) {
        addError(rn, 'importCharges', 'Import charges must be 0 or more');
      }
    }

    // ── Group rows sharing the same normalized PO number ─────────────────
    const groups = new Map(); // normalizedPo -> { poNumber (first raw value), rows: [...] }
    for (const row of rows) {
      if (!row.poNumber || !String(row.poNumber).trim()) continue; // already flagged above
      const key = normalizePoNumber(row.poNumber);
      if (!groups.has(key)) groups.set(key, { poNumber: String(row.poNumber).trim(), rows: [] });
      groups.get(key).rows.push(row);
    }

    // ── Within one PO, vendorCode/purchaseDate/currency/invoiceNumber must
    // all match across every row ──
    for (const group of groups.values()) {
      const [first, ...rest] = group.rows;
      for (const field of IMPORT_CONSISTENCY_FIELDS) {
        const baseline = String(first[field] ?? '').trim();
        for (const row of rest) {
          if (String(row[field] ?? '').trim() !== baseline) {
            addError(row.rowNumber, field, `All rows for PO "${group.poNumber}" must have the same ${field}`);
          }
        }
      }
    }

    // ── Vendor / item lookups — exact code match (case-insensitive), else
    // a unique case-insensitive name match ──
    const vendorCache = new Map();
    async function resolveVendor(code) {
      const key = String(code).trim().toLowerCase();
      if (vendorCache.has(key)) return vendorCache.get(key);
      let vendor = await req.db('inv_vendors').whereRaw('LOWER(vendor_code) = ?', [key]).first();
      if (!vendor) {
        const byName = await req.db('inv_vendors').whereRaw('LOWER(name) = ?', [key]);
        if (byName.length === 1) vendor = byName[0];
        else if (byName.length > 1) vendor = 'AMBIGUOUS';
      }
      const result = vendor || 'NOT_FOUND';
      vendorCache.set(key, result);
      return result;
    }
    // Closest existing vendors for a "not found" vendorCode (vendor list
    // loaded once per import, only if needed; results cached per value).
    let allVendorsForSuggestions = null;
    const vendorSuggestionCache = new Map();
    async function suggestVendors(code) {
      const raw = String(code).trim();
      if (vendorSuggestionCache.has(raw)) return vendorSuggestionCache.get(raw);
      if (!allVendorsForSuggestions) {
        allVendorsForSuggestions = await req.db('inv_vendors').select('id', 'vendor_code', 'name');
      }
      const s = closestRecords(raw, allVendorsForSuggestions, { codeColumn: 'vendor_code', fields: ['vendor_code', 'name'] });
      vendorSuggestionCache.set(raw, s);
      return s;
    }
    // Item-code lookup, in order: 1) exact item code, 2) exact item name,
    // 3) normalized item code, 4) normalized item name/display name
    // (normalizeForMatch: NFC, accents stripped so "Ö" = "O", ®/™/© dropped,
    // all whitespace incl. non-breaking spaces dropped, case-insensitive).
    // Stops at the first step that finds anything (a unique hit
    // resolves it, more than one hit is reported as ambiguous and never
    // guessed) — later steps never run once an earlier one matched. Steps 3/4
    // exist because Excel's spacing/symbols around item names/codes often
    // don't exactly match what's saved in the ERP (e.g. "Model R - X" vs
    // "Model R- X", or "ÖLFLEX® UNIPLUS" vs "OLFLEX UNIPLUS") — this is a read-only comparison; nothing is ever written
    // back to inv_items.
    let allItemsForSpacingFallback = null;
    async function getAllItemsForSpacingFallback() {
      if (!allItemsForSpacingFallback) {
        allItemsForSpacingFallback = await req.db('inv_items').select('id', 'item_code', 'name', 'display_name');
      }
      return allItemsForSpacingFallback;
    }
    const itemCache = new Map();
    async function resolveItem(code) {
      const raw = String(code).trim();
      const key = raw.toLowerCase();
      if (itemCache.has(key)) return itemCache.get(key);

      let result = null;

      // Step 1: exact item code (case-insensitive)
      let rows = await req.db('inv_items').whereRaw('LOWER(item_code) = ?', [key]);
      if (rows.length === 1) result = { item: rows[0] };
      else if (rows.length > 1) result = { ambiguous: true, candidates: rows };

      // Step 2: exact item name (case-insensitive)
      if (!result) {
        rows = await req.db('inv_items').whereRaw('LOWER(name) = ?', [key]);
        if (rows.length === 1) result = { item: rows[0] };
        else if (rows.length > 1) result = { ambiguous: true, candidates: rows };
      }

      // Steps 3 & 4: normalized comparison — compared in memory against every item
      // (cached once per import, not refetched per row)
      if (!result) {
        const noSpaceKey = normalizeForMatch(raw);
        const allItems = await getAllItemsForSpacingFallback();

        // Step 3: item code, normalized
        let candidates = allItems.filter((it) => it.item_code && normalizeForMatch(it.item_code) === noSpaceKey);
        if (candidates.length === 1) {
          result = { item: candidates[0], matchedBySpacing: true, matchedValue: candidates[0].item_code };
        } else if (candidates.length > 1) {
          result = { ambiguous: true, candidates };
        }

        // Step 4: item name OR display name, normalized (one combined step)
        if (!result) {
          candidates = allItems.filter((it) =>
            (it.name && normalizeForMatch(it.name) === noSpaceKey) ||
            (it.display_name && normalizeForMatch(it.display_name) === noSpaceKey));
          if (candidates.length === 1) {
            const matched = candidates[0];
            const matchedValue = (matched.name && normalizeForMatch(matched.name) === noSpaceKey)
              ? matched.name
              : matched.display_name;
            result = { item: matched, matchedBySpacing: true, matchedValue };
          } else if (candidates.length > 1) {
            result = { ambiguous: true, candidates };
          }
        }
      }

      // Not found: suggest the closest existing items so the difference is
      // easy to spot.
      const final = result || {
        notFound: true,
        suggestions: closestRecords(raw, await getAllItemsForSpacingFallback(),
          { codeColumn: 'item_code', fields: ['item_code', 'name', 'display_name'] }),
      };
      itemCache.set(key, final);
      return final;
    }

    const resolvedVendorByRow = new Map(); // rowNumber -> vendor row (only set when resolved cleanly)
    const resolvedItemByRow = new Map();
    for (const row of rows) {
      if (row.vendorCode && String(row.vendorCode).trim()) {
        const vendor = await resolveVendor(row.vendorCode);
        if (vendor === 'NOT_FOUND') {
          const suggestions = await suggestVendors(row.vendorCode);
          addError(row.rowNumber, 'vendorCode', `Vendor code ${row.vendorCode} not found`,
            { value: row.vendorCode, suggestions: suggestions.map(publicSuggestion) });
        }
        else if (vendor === 'AMBIGUOUS') addError(row.rowNumber, 'vendorCode', `Vendor name ${row.vendorCode} matches more than one vendor`);
        else resolvedVendorByRow.set(row.rowNumber, vendor);
      }
      if (row.itemCode && String(row.itemCode).trim()) {
        const resolved = await resolveItem(row.itemCode);
        if (resolved.notFound) {
          const hint = resolved.suggestions.length ? ` Did you mean: ${resolved.suggestions.map(suggestionLabel).join(', ')}?` : '';
          addError(row.rowNumber, 'itemCode', `Item code ${row.itemCode} not found.${hint}`,
            { value: row.itemCode, suggestions: resolved.suggestions.map(publicSuggestion) });
        } else if (resolved.ambiguous) {
          const names = resolved.candidates.map((c) => c.item_code || c.name).join(', ');
          addError(row.rowNumber, 'itemCode', `Matches more than one item: ${names}`);
        } else {
          resolvedItemByRow.set(row.rowNumber, resolved.item);
          if (resolved.matchedBySpacing) {
            addWarning(row.rowNumber, 'itemCode', `Matched '${row.itemCode}' to existing item '${resolved.matchedValue}'`);
          }
        }
      }
    }

    // ── PO number must not already exist ──────────────────────────────────
    for (const group of groups.values()) {
      const existing = await req.db('inv_purchases')
        .whereRaw('LTRIM(RTRIM(LOWER(po_number))) = ?', [normalizePoNumber(group.poNumber)]).first();
      if (existing) {
        for (const row of group.rows) addError(row.rowNumber, 'poNumber', `PO number "${group.poNumber}" already exists`);
      }
    }

    errors.sort((a, b) => (a.rowNumber || 0) - (b.rowNumber || 0));
    warnings.sort((a, b) => (a.rowNumber || 0) - (b.rowNumber || 0));
    const summary = { purchases: groups.size, lines: rows.length };

    if (dryRun) {
      return res.json({ valid: errors.length === 0, summary, errors, warnings, created: [] });
    }
    if (errors.length > 0) {
      return res.status(400).json({ valid: false, summary, errors, warnings, created: [] });
    }

    // ── Clean file — create every PO + its lines in ONE transaction, so a
    // partial-file failure (e.g. a genuine race on a PO number) never leaves
    // some purchases created and others missing ──
    const created = [];
    try {
      await req.db.transaction(async (trx) => {
        for (const group of groups.values()) {
          // Re-check right before inserting — the check above ran before this
          // transaction opened, so another request could have created the
          // same PO number in between. isImportUniqueViolation below is the
          // real atomic backstop once a unique index exists.
          const existing = await trx('inv_purchases')
            .whereRaw('LTRIM(RTRIM(LOWER(po_number))) = ?', [normalizePoNumber(group.poNumber)]).first();
          if (existing) throw Object.assign(new Error(`PO number "${group.poNumber}" already exists`), { isImportDuplicate: true });

          const first = group.rows[0];
          const vendor = resolvedVendorByRow.get(first.rowNumber);
          const id = 'po_' + Date.now() + Math.random().toString(36).slice(2, 8);
          const currency = (first.currency && String(first.currency).trim()) || vendor.currency || 'INR';
          await trx('inv_purchases').insert({
            id, po_number: group.poNumber, vendor_id: vendor.id, status: 'pending',
            order_date: parseImportDate(first.purchaseDate) || new Date(),
            invoice_number: (first.invoiceNumber && String(first.invoiceNumber).trim()) || null,
            currency, notes: null, created_by: req.user?.userId || null,
          });
          for (const row of group.rows) {
            const item = resolvedItemByRow.get(row.rowNumber);
            await trx('inv_purchase_items').insert({
              id: 'poi_' + Date.now() + Math.random().toString(36).slice(2, 6),
              purchase_id: id, item_id: item.id,
              vendor_item_code: row.vendorItemCode || null,
              quantity_ordered: row.quantity,
              unit_cost: row.unitCost || 0,
              freight_cost: row.freightCharges || 0,
              import_charges: row.importCharges || 0,
              lead_time_days: row.leadTimeDays || null,
            });
          }
          created.push({ id, poNumber: group.poNumber });
        }
      });
    } catch (e) {
      if (e.isImportDuplicate || isImportUniqueViolation(e)) {
        return res.status(400).json({
          valid: false, summary, created: [], warnings,
          errors: [{ rowNumber: null, column: 'poNumber', message: e.message || 'A duplicate PO number was found during import.' }],
        });
      }
      throw e;
    }

    for (const c of created) {
      const saved = await req.db('inv_purchases').where({ id: c.id }).first();
      req.io.to(req.company.slug).emit('inv:purchase_created', mapPurchase(saved));
    }
    res.json({ valid: true, summary, errors: [], warnings, created });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Excel import for Vendors and Items ─────────────────────────────────────
// Same contract as POST /purchases/import above: the frontend parses the
// sheet and sends { dryRun, rows: [{ rowNumber, ...fields }] }; the response
// is { valid, summary: { toCreate, skipped }, errors, warnings, created }.
// Rows whose code (or, with no code, whose name) already exists in the ERP
// are never created or updated — they get a warning and are skipped. Codes
// and names are compared with normalizeForMatch (NFC, accents stripped,
// ®/™/© and all whitespace dropped, case-insensitive); the values saved are
// the Excel text, only trimmed. All new rows go in ONE transaction.

const importText = (v) => (v === undefined || v === null ? '' : String(v).trim());
const isBlank = (v) => importText(v) === '';
const IMPORT_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Yes/No/True/False/Y/N/1/0 (any case) or a real boolean -> true/false;
// anything else -> undefined (reported as an error by the caller).
function parseImportBool(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v === 1 ? true : v === 0 ? false : undefined;
  const s = importText(v).toLowerCase();
  if (['yes', 'y', 'true', '1'].includes(s)) return true;
  if (['no', 'n', 'false', '0'].includes(s)) return false;
  return undefined;
}

// Shared validate -> skip -> insert flow for the vendor and item imports.
// cfg: { table, idPrefix, codeField, codeColumn, label, textFields: [[field, column, maxLen]],
//        validateRow(row, addError) -> extra insert columns, event, mapper }
async function runMasterImport(req, res, cfg) {
  const dryRun = !!req.body.dryRun;
  const rows = Array.isArray(req.body.rows) ? req.body.rows : null;
  if (!rows || !rows.length) return res.status(400).json({ error: 'rows is required and must be a non-empty array' });
  if (rows.length > IMPORT_MAX_ROWS) {
    return res.status(400).json({ error: `Cannot import more than ${IMPORT_MAX_ROWS} rows in one file.` });
  }

  const errors = [];
  const addError = (rowNumber, column, message) => errors.push({ rowNumber, column, message });
  const warnings = [];
  const addWarning = (rowNumber, column, message) => warnings.push({ rowNumber, column, message });

  // Existing records, loaded once, keyed by normalized code / name.
  const existing = await req.db(cfg.table).select('id', cfg.codeColumn, 'name');
  const existingCodes = new Set();
  const existingNames = new Set();
  for (const r of existing) {
    if (!isBlank(r[cfg.codeColumn])) existingCodes.add(normalizeForMatch(r[cfg.codeColumn]));
    if (!isBlank(r.name)) existingNames.add(normalizeForMatch(r.name));
  }

  // ── Decide which rows are skipped (already in the ERP) ──
  const entries = rows.map((row, i) => ({
    row,
    rn: row && row.rowNumber != null ? row.rowNumber : i + 2,
    code: importText(row && row[cfg.codeField]),
    name: importText(row && row.name),
  }));
  const toCreate = [];
  let skipped = 0;
  for (const e of entries) {
    if (e.code && existingCodes.has(normalizeForMatch(e.code))) {
      addWarning(e.rn, cfg.codeField, `${cfg.label} code ${e.code} already exists, it will be skipped`);
      skipped++;
    } else if (!e.code && e.name && existingNames.has(normalizeForMatch(e.name))) {
      addWarning(e.rn, 'name', `${cfg.label} ${e.name} already exists, it will be skipped`);
      skipped++;
    } else {
      toCreate.push(e);
    }
  }

  // ── Validate every row that would be created (all errors collected) ──
  for (const e of toCreate) {
    const { row, rn } = e;
    if (!e.name) addError(rn, 'name', 'Name is required');
    for (const [field, , maxLen] of cfg.textFields) {
      const t = importText(row[field]);
      if (t.length > maxLen) addError(rn, field, `${field} must be at most ${maxLen} characters`);
    }
    e.extra = cfg.validateRow(row, (column, message) => addError(rn, column, message));
  }

  // ── Duplicate codes inside the file (among rows that would be created) ──
  const byCode = new Map();
  for (const e of toCreate) {
    if (!e.code) continue;
    const key = normalizeForMatch(e.code);
    if (!byCode.has(key)) byCode.set(key, []);
    byCode.get(key).push(e);
  }
  for (const group of byCode.values()) {
    if (group.length < 2) continue;
    const rowList = group.map((g) => g.rn).join(', ');
    for (const g of group) {
      addError(g.rn, cfg.codeField, `${cfg.label} code ${g.code} appears more than once in this file (rows ${rowList})`);
    }
  }

  errors.sort((a, b) => (a.rowNumber || 0) - (b.rowNumber || 0));
  warnings.sort((a, b) => (a.rowNumber || 0) - (b.rowNumber || 0));
  const summary = { toCreate: toCreate.length, skipped };

  if (dryRun) return res.json({ valid: errors.length === 0, summary, errors, warnings, created: [] });
  if (errors.length > 0) return res.status(400).json({ valid: false, summary, errors, warnings, created: [] });

  // ── Clean file — insert every new row in ONE transaction ──
  const stamp = Date.now();
  const records = toCreate.map((e, i) => {
    const rec = {
      id: `${cfg.idPrefix}${stamp}${i}${Math.random().toString(36).slice(2, 6)}`,
      [cfg.codeColumn]: e.code || null,
      name: e.name,
      created_by: req.user?.userId || null,
    };
    for (const [field, column] of cfg.textFields) {
      if (column === cfg.codeColumn || column === 'name') continue;
      rec[column] = importText(e.row[field]) || null;
    }
    return Object.assign(rec, e.extra);
  });

  try {
    await req.db.transaction(async (trx) => {
      // 100 rows per INSERT keeps well under SQL Server's 2100-parameter limit.
      for (let i = 0; i < records.length; i += 100) {
        await trx(cfg.table).insert(records.slice(i, i + 100));
      }
    });
  } catch (e) {
    // Unique index on the code column: someone created the same code between
    // validation and this insert. Nothing was saved (transaction rolled back).
    if (isImportUniqueViolation(e)) {
      return res.status(400).json({
        valid: false, summary, warnings, created: [],
        errors: [{ rowNumber: null, column: cfg.codeField, message: `A ${cfg.label.toLowerCase()} code in this file was created by someone else while importing. Nothing was saved — please run the import again.` }],
      });
    }
    throw e;
  }

  const created = records.map((r) => ({ id: r.id, code: r[cfg.codeColumn], name: r.name }));
  const ids = records.map((r) => r.id);
  for (let i = 0; i < ids.length; i += 500) {
    const saved = await req.db(cfg.table).whereIn('id', ids.slice(i, i + 500));
    for (const s of saved) req.io.to(req.company.slug).emit(cfg.event, cfg.mapper(s));
  }
  res.json({ valid: true, summary, errors: [], warnings, created });
}

// Number validator for imports: blank -> fallback; otherwise must be a number
// within [min, max].
function importNumber(value, column, { min, max, fallback, label }, addError) {
  if (isBlank(value)) return fallback;
  const n = Number(typeof value === 'string' ? value.trim() : value);
  if (!Number.isFinite(n) || n < min || (max != null && n > max)) {
    addError(column, max != null ? `${label} must be a number from ${min} to ${max}` : `${label} must be a number ${min} or more`);
    return fallback;
  }
  return n;
}

// POST /vendors/import
router.post('/vendors/import', async (req, res) => {
  try {
    await runMasterImport(req, res, {
      table: 'inv_vendors', idPrefix: 'ven_', codeField: 'vendorCode', codeColumn: 'vendor_code', label: 'Vendor',
      event: 'inv:vendor_created', mapper: mapVendor,
      textFields: [
        ['vendorCode', 'vendor_code', 50], ['name', 'name', 200], ['legalName', 'legal_name', 200],
        ['vendorGroup', 'vendor_group', 100], ['contactName', 'contact_name', 200], ['email', 'email', 200],
        ['phone', 'phone', 50], ['address', 'address', 500], ['notes', 'notes', Infinity],
      ],
      validateRow(row, addError) {
        const email = importText(row.email);
        if (email && !IMPORT_EMAIL_RE.test(email)) addError('email', 'Email does not look valid');
        let currency = importText(row.currency);
        if (currency && !/^[A-Za-z]{3}$/.test(currency)) addError('currency', 'Currency must be a 3-letter code');
        currency = currency ? currency.toUpperCase() : 'INR';
        const rating = (field, label) => importNumber(row[field], field, { min: 0, max: 5, fallback: null, label }, addError);
        return {
          currency,
          rating_price: rating('priceRating', 'Price rating'),
          rating_quality: rating('qualityRating', 'Quality rating'),
          rating_lead_time: rating('leadTimeRating', 'Lead time rating'),
        };
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /items/import — creates item master records only; no stock, stock
// lots or serial units (imported items start with zero stock).
router.post('/items/import', async (req, res) => {
  try {
    await runMasterImport(req, res, {
      table: 'inv_items', idPrefix: 'item_', codeField: 'itemCode', codeColumn: 'item_code', label: 'Item',
      event: 'inv:item_created', mapper: mapItem,
      textFields: [
        ['itemCode', 'item_code', 50], ['name', 'name', 200], ['displayName', 'display_name', 200],
        ['itemGroup', 'item_group', 100], ['itemClass', 'item_class', 100], ['notes', 'notes', Infinity],
        ['unit', 'unit', 20],
      ],
      validateRow(row, addError) {
        const num = (field, label) => importNumber(row[field], field, { min: 0, fallback: 0, label }, addError);
        let serial = false;
        if (!isBlank(row.serialTracked)) {
          serial = parseImportBool(row.serialTracked);
          if (serial === undefined) { addError('serialTracked', 'Serial tracked must be Yes/No, True/False or 1/0'); serial = false; }
        }
        return {
          unit: importText(row.unit) || 'pcs',
          stock_min: num('minStock', 'Min stock'),
          stock_max: num('maxStock', 'Max stock'),
          stock_reorder: num('reorderLevel', 'Reorder level'),
          serial_tracked: serial ? 1 : 0,
        };
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /purchases/:id/items — add one or more brand-new line items to an
// EXISTING purchase, from the Edit Purchase modal. Distinct from
// PATCH /purchases/:purchaseId/items/:lineId above, which only edits a line
// that's already there — until now there was no way to add a new one once
// the PO itself had already been created. Body: { lines: [{ itemId,
// quantityOrdered, unitCost?, freightCost?, importCharges?, leadTimeDays?,
// vendorItemCode? }, ...] } — same line shape POST /purchases itself takes.
router.post('/purchases/:id/items', async (req, res) => {
  try {
    const purchase = await req.db('inv_purchases').where({ id: req.params.id }).first();
    if (!purchase) return res.status(404).json({ error: 'Purchase not found' });
    if (purchase.status === 'cancelled') return res.status(400).json({ error: 'Purchase was cancelled.' });

    const { lines } = req.body;
    if (!Array.isArray(lines) || !lines.length) {
      return res.status(400).json({ error: 'At least one line item is required' });
    }
    for (const line of lines) {
      if (!line.itemId || line.quantityOrdered == null || Number(line.quantityOrdered) <= 0) {
        return res.status(400).json({ error: 'Each line needs a valid itemId and a positive quantityOrdered' });
      }
    }
    const itemIds = [...new Set(lines.map(l => l.itemId))];
    const foundItems = await req.db('inv_items').whereIn('id', itemIds);
    if (foundItems.length !== itemIds.length) {
      const foundIds = new Set(foundItems.map(i => i.id));
      const missing = itemIds.find(id => !foundIds.has(id));
      return res.status(400).json({ error: `Item not found: ${missing}` });
    }

    const createdIds = [];
    for (const line of lines) {
      const lineId = 'poi_' + Date.now() + Math.random().toString(36).slice(2, 6);
      await req.db('inv_purchase_items').insert({
        id: lineId, purchase_id: req.params.id, item_id: line.itemId,
        vendor_item_code: line.vendorItemCode || null,
        quantity_ordered: line.quantityOrdered,
        unit_cost: line.unitCost || 0,
        freight_cost: line.freightCost || 0,
        import_charges: line.importCharges || 0,
        lead_time_days: line.leadTimeDays || null,
      });
      createdIds.push(lineId);
    }

    // A newly-added, not-yet-received line means the purchase as a whole is
    // no longer fully received (even if it was before) — recompute status
    // the same way /receive-lines does, so a PO doesn't stay marked
    // "received" while it actually has real outstanding quantity on it.
    const refreshedLines = await req.db('inv_purchase_items').where({ purchase_id: req.params.id });
    const totalOrdered = refreshedLines.reduce((s, l) => s + Number(l.quantity_ordered), 0);
    const totalReceived = refreshedLines.reduce((s, l) => s + Number(l.quantity_received || 0), 0);
    const newStatus = totalReceived <= 0 ? 'pending' : (totalReceived >= totalOrdered ? 'received' : 'partial');
    if (newStatus !== purchase.status) {
      await req.db('inv_purchases').where({ id: req.params.id }).update({ status: newStatus, updated_at: new Date() });
    }

    const savedPurchase = await req.db('inv_purchases').where({ id: req.params.id }).first();
    req.io.to(req.company.slug).emit('inv:purchase_updated', mapPurchase(savedPurchase));
    res.json({ ...mapPurchase(savedPurchase), items: refreshedLines.map(mapPurchaseItem) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.patch('/purchases/:id', async (req, res) => {
  try {
    const b = req.body;
    const updates = { updated_at: new Date() };
    if (b.poNumber !== undefined) updates.po_number = b.poNumber || null;
    if (b.vendorId !== undefined) updates.vendor_id = b.vendorId || null;
    if (b.orderDate !== undefined) updates.order_date = b.orderDate;
    if (b.status !== undefined) updates.status = b.status;
    if (b.notes !== undefined) updates.notes = b.notes;
    if (b.expectedDate !== undefined) updates.expected_date = b.expectedDate;
    if (b.invoiceNumber !== undefined) updates.invoice_number = b.invoiceNumber;
    if (b.currency !== undefined) updates.currency = b.currency;
    // Manual override — /receive and /receive-lines stamp this (with their
    // receivedDate, or today) when a purchase is marked received, but the Edit Purchase modal
    // needs to let someone correct it to the real delivery date after the fact.
    if (b.receivedDate !== undefined) updates.received_date = b.receivedDate;
    await req.db('inv_purchases').where({ id: req.params.id }).update(updates);
    const saved = await req.db('inv_purchases').where({ id: req.params.id }).first();
    if (!saved) return res.status(404).json({ error: 'Purchase not found' });
    req.io.to(req.company.slug).emit('inv:purchase_updated', mapPurchase(saved));
    res.json(mapPurchase(saved));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Optional "receivedDate" (YYYY-MM-DD) for /receive and /receive-lines.
// Returns { date: 'YYYY-MM-DD' | null } or { error }. null = not sent (callers
// fall back to today, as before). The string is passed as-is to the DATE
// columns — never through a JS Date — so there's no timezone shift
// (20/05/2025 always stays 20/05/2025).
function toDateOnlyString(v) {
  if (!v) return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10); // DATE columns come back as UTC midnight
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}
function parseReceivedDate(value, purchase) {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return { date: null };
  const s = typeof value === 'string' ? value.trim() : '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const d = m && new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (!m || d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    return { error: 'Receive date must be a valid date in YYYY-MM-DD format.' };
  }
  const orderDate = toDateOnlyString(purchase.order_date);
  if (orderDate && s < orderDate) {
    return { error: `Receive date (${s}) cannot be before the purchase's order date (${orderDate}).` };
  }
  // Up to 1 day ahead of today (UTC) is allowed for timezone differences.
  const latest = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (s > latest) return { error: `Receive date (${s}) cannot be in the future.` };
  return { date: s };
}

// ── Exchange rate entered when receiving a foreign-currency purchase ─────────
// The user may type the real rate from the invoice; otherwise the automatic
// rate for the PO's order date is used (as before). The rate used, the PO
// currency and the lot's landed unit cost in that currency are saved on each
// lot (sql/patch_inv_stock_lots_exchange_rate.sql) so the rate can be
// corrected later. INR purchases always use 1.
const RATE_WARN_DIFF = 0.2; // warn (never block) when > 20% away from the automatic rate
const RATE_COLUMNS_MISSING = 'Exchange rates on receipts are not set up for this company yet — run sql/patch_inv_stock_lots_exchange_rate.sql on its database.';
const lotRateColumnsByCompany = new Map();
async function hasLotRateColumns(req) {
  const key = req.company?.slug;
  if (lotRateColumnsByCompany.get(key)) return true;
  const exists = await req.db.schema.hasColumn('inv_stock_lots', 'exchange_rate');
  if (exists) lotRateColumnsByCompany.set(key, true);
  return exists;
}
const isBaseCurrencyPurchase = (p) => !p.currency || String(p.currency).toUpperCase() === BASE_CURRENCY;
const round4 = (n) => Math.round(n * 10000) / 10000;
const round2 = (n) => Math.round(n * 100) / 100;

// { rate: null } when not given, { rate } or { error }.
function parseExchangeRate(value) {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return { rate: null };
  const n = typeof value === 'number' ? value : (typeof value === 'string' ? Number(value.trim()) : NaN);
  if (!Number.isFinite(n) || n <= 0) return { error: 'Exchange rate must be a number greater than 0.' };
  if (n > 1000000) return { error: 'Exchange rate is too large — enter how many INR one unit of the purchase currency costs.' };
  return { rate: Math.round(n * 1e6) / 1e6 };
}

// A warning (never an error) when the entered rate is far from the automatic one.
function rateWarnings(purchase, rate, autoRate, autoError) {
  if (autoRate == null) {
    return [{ code: 'AUTO_RATE_UNAVAILABLE', message: `Couldn't fetch the automatic ${purchase.currency}→${BASE_CURRENCY} rate to compare with; the rate entered (${rate}) was used.${autoError ? ` (${autoError.message})` : ''}` }];
  }
  const diff = (rate - autoRate) / autoRate;
  if (Math.abs(diff) <= RATE_WARN_DIFF) return [];
  return [{
    code: 'RATE_DIFFERS_FROM_AUTO', enteredRate: rate, autoRate,
    message: `The rate entered (${rate}) is ${Math.round(Math.abs(diff) * 100)}% ${diff > 0 ? 'higher' : 'lower'} than the automatic ${purchase.currency}→${BASE_CURRENCY} rate for the order date (${autoRate}). Please double-check it.`,
  }];
}

// Rate for a receipt: INR -> 1; entered rate -> used (automatic rate only
// fetched to compare, never required); none -> automatic rate (502 if it
// can't be fetched, exactly as before).
async function resolveReceiptRate(purchase, rawRate) {
  if (isBaseCurrencyPurchase(purchase)) return { rate: 1, source: 'base', autoRate: 1, warnings: [] };
  const parsed = parseExchangeRate(rawRate);
  if (parsed.error) return { status: 400, error: parsed.error, code: 'INVALID_EXCHANGE_RATE' };
  let autoRate = null; let autoError = null;
  try { autoRate = await getHistoricalRate(purchase.currency, new Date(purchase.order_date)); } catch (e) { autoError = e; }
  if (parsed.rate === null) {
    if (autoRate == null) {
      return { status: 502, error: `Couldn't fetch a real ${purchase.currency}->${BASE_CURRENCY} exchange rate — enter the rate from the invoice, or try again shortly. (${autoError?.message || 'no rate'})` };
    }
    return { rate: autoRate, source: 'auto', autoRate, warnings: [] };
  }
  return { rate: parsed.rate, source: 'manual', autoRate, warnings: rateWarnings(purchase, parsed.rate, autoRate, autoError) };
}

// A purchase line's landed unit cost in the PO's own currency: unit cost plus
// freight + import charges. Two ways to get the charges, in order:
//  - receiptCharges ({ qty, freightCost, importCharges }, this receipt's own
//    freight/import, sql/patch_inv_stock_lots_receipt_charges.sql): divided
//    over `qty` (the quantity actually being received in THIS call) — so a PO
//    received across several invoices can give each invoice's batch its own
//    charges, instead of every batch sharing one PO-wide average.
//  - otherwise, the PO line's freight_cost/import_charges spread over the
//    full ordered quantity (the only option before receiptCharges existed,
//    and still what's used for a receipt where nobody entered them).
// × rate = the lot's INR unit cost.
function landedUnitCostInPoCurrency(line, receiptCharges) {
  const base = Number(line.unit_cost || 0);
  if (receiptCharges && Number(receiptCharges.qty) > 0) {
    const perUnit = (Number(receiptCharges.freightCost || 0) + Number(receiptCharges.importCharges || 0)) / Number(receiptCharges.qty);
    return base + perUnit;
  }
  const ordered = Number(line.quantity_ordered);
  if (!(ordered > 0)) return base;
  return (base * ordered + Number(line.freight_cost || 0) + Number(line.import_charges || 0)) / ordered;
}

// createLot fields for a purchase receipt: INR unit cost, plus — once the
// columns exist — the rate/currency/pre-conversion cost, and (when this
// receipt entered its own freight/import) that charge total on the lot
// itself, so it can be corrected later without guessing what was entered.
// freightCost/importCharges are stored in BASE_CURRENCY (INR), same as
// unitCost — originalFreightCost/originalImportCharges keep the PO-currency
// amount actually entered, so a later exchange-rate correction can
// re-convert them (see the PATCH /receipts/:lotId freight/import handling).
function receiptLotCost(purchase, line, rate, withRateColumns, receiptCharges) {
  const original = landedUnitCostInPoCurrency(line, receiptCharges);
  return {
    unitCost: original * rate,
    ...(withRateColumns ? {
      exchangeRate: rate,
      originalCurrency: (purchase.currency || BASE_CURRENCY).toUpperCase().slice(0, 3),
      originalUnitCost: round4(original),
    } : {}),
    ...(receiptCharges ? {
      freightCost: round2(Number(receiptCharges.freightCost || 0) * rate),
      importCharges: round2(Number(receiptCharges.importCharges || 0) * rate),
      originalFreightCost: Number(receiptCharges.freightCost || 0),
      originalImportCharges: Number(receiptCharges.importCharges || 0),
    } : {}),
  };
}

// { value } (a number >= 0, or null when not sent) or { error }.
function parseChargeAmount(value, label) {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return { value: null };
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || n < 0) return { error: `${label} must be 0 or more.` };
  return { value: Math.round(n * 100) / 100 };
}

// Whether this company's DB has freight_cost/import_charges on inv_stock_lots
// (sql/patch_inv_stock_lots_receipt_charges.sql) — same cached-check pattern
// as hasLotRateColumns, just for the charges patch instead of the rate one.
const CHARGE_COLUMNS_MISSING = 'Per-receipt freight/import charges are not set up for this company yet — run sql/patch_inv_stock_lots_receipt_charges.sql on its database.';
const lotChargeColumnsByCompany = new Map();
async function hasLotChargeColumns(req) {
  const key = req.company?.slug;
  if (lotChargeColumnsByCompany.get(key)) return true;
  const exists = await req.db.schema.hasColumn('inv_stock_lots', 'freight_cost');
  if (exists) lotChargeColumnsByCompany.set(key, true);
  return exists;
}

// GET /purchases/:id/suggested-rate — pre-fills the receive form's rate field.
router.get('/purchases/:id/suggested-rate', async (req, res) => {
  try {
    const purchase = await req.db('inv_purchases').where({ id: req.params.id }).first();
    if (!purchase) return res.status(404).json({ error: 'Purchase not found' });
    if (isBaseCurrencyPurchase(purchase)) return res.json({ currency: BASE_CURRENCY, suggestedRate: 1, source: 'base currency' });
    const orderDate = toDateOnlyString(purchase.order_date);
    try {
      const rate = await getHistoricalRate(purchase.currency, new Date(purchase.order_date));
      res.json({ currency: purchase.currency, suggestedRate: rate, source: 'auto (order date)', orderDate });
    } catch (e) {
      // Not fatal: the user can still type the invoice rate.
      res.json({ currency: purchase.currency, suggestedRate: null, source: null, orderDate, error: `Couldn't fetch the automatic rate: ${e.message}` });
    }
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/purchases/:id/receive', async (req, res) => {
  try {
    const { invoiceNumber, lotRefs, lineCharges } = req.body;
    const purchase = await req.db('inv_purchases').where({ id: req.params.id }).first();
    if (!purchase) return res.status(404).json({ error: 'Purchase not found' });
    if (purchase.status === 'received') return res.status(400).json({ error: 'Already received.' });
    if (purchase.status === 'cancelled') return res.status(400).json({ error: 'Purchase was cancelled.' });
    const parsedDate = parseReceivedDate(req.body.receivedDate, purchase);
    if (parsedDate.error) return res.status(400).json({ error: parsedDate.error, code: 'INVALID_RECEIVED_DATE' });
    const receivedDate = parsedDate.date; // 'YYYY-MM-DD' or null (= today)

    // Real currency conversion, worked out ONCE here (an external API call has
    // no business running inside the DB transaction below): the rate the
    // user entered from the invoice (body.exchangeRate), else the rate as of
    // the PO's own order_date — not today's rate; see utils/currencyConvert.js
    // for why. A purchase already in INR always uses 1 (zero behavior change).
    // This is the fix for the real incident where a non-INR purchase's cost
    // was stored completely unconverted.
    const fx = await resolveReceiptRate(purchase, req.body.exchangeRate);
    if (fx.error) return res.status(fx.status).json({ error: fx.error, ...(fx.code ? { code: fx.code } : {}) });
    const fxRate = fx.rate;
    const withRateColumns = await hasLotRateColumns(req);

    // Optional, per line: { [purchaseItemId]: { freightCost, importCharges } }
    // — this receipt's own freight/import (sql/patch_inv_stock_lots_receipt_charges.sql),
    // divided over whatever that line actually receives in this call rather
    // than its full ordered quantity. A line with nothing in lineCharges
    // keeps using its PO line's amortized share, exactly as before.
    const chargesByLine = new Map();
    if (lineCharges && typeof lineCharges === 'object') {
      if (!(await hasLotChargeColumns(req))) return res.status(503).json({ error: CHARGE_COLUMNS_MISSING });
      for (const [lineId, c] of Object.entries(lineCharges)) {
        const freight = parseChargeAmount(c?.freightCost, 'Freight charges');
        if (freight.error) return res.status(400).json({ error: freight.error });
        const imp = parseChargeAmount(c?.importCharges, 'Import charges');
        if (imp.error) return res.status(400).json({ error: imp.error });
        if (freight.value !== null || imp.value !== null) {
          chargesByLine.set(lineId, { freightCost: freight.value || 0, importCharges: imp.value || 0 });
        }
      }
    }

    const lines = await req.db('inv_purchase_items').where({ purchase_id: req.params.id });
    const touchedItemIds = new Set();

    // Receiving updates the line, creates its lot, and marks the purchase
    // received together — if any step fails partway (e.g. a transient DB
    // disconnect), the whole receipt rolls back instead of leaving a purchase
    // marked "received" with a missing stock lot (the exact drift that
    // required a manual reconciliation across 874 items previously).
    await req.db.transaction(async (trx) => {
      for (const line of lines) {
        const outstanding = Number(line.quantity_ordered) - Number(line.quantity_received || 0);
        if (outstanding > 0) {
          await trx('inv_purchase_items').where({ id: line.id }).update({ quantity_received: line.quantity_ordered });
          const lineCharge = chargesByLine.get(line.id);
          const lotId = await createLot(trx, {
            itemId: line.item_id,
            lotRef: (lotRefs && lotRefs[line.id]) || `${purchase.po_number}-${line.id.slice(-6)}`,
            vendorId: purchase.vendor_id, purchaseItemId: line.id,
            quantity: outstanding,
            // landed cost × rate (+ rate columns, + this receipt's own freight/import if given)
            ...receiptLotCost(purchase, line, fxRate, withRateColumns, lineCharge ? { ...lineCharge, qty: outstanding } : null),
            receivedDate: receivedDate || new Date(), source: 'purchase',
            invoiceNumber: typeof invoiceNumber === 'string' ? invoiceNumber.trim() : null,
          });
          await createSerialUnitsForLot(trx, { itemId: line.item_id, lotId, purchaseItemId: line.id, quantity: outstanding });
          touchedItemIds.add(line.item_id);
        }
      }
      for (const itemId of touchedItemIds) {
        await recomputeItemStock(trx, itemId);
      }
      // received_date: the sent receivedDate; else keep one already saved
      // (e.g. via PATCH /purchases/:id); else today.
      await trx('inv_purchases').where({ id: req.params.id }).update({
        status: 'received', updated_at: new Date(),
        ...(receivedDate ? { received_date: receivedDate } : purchase.received_date ? {} : { received_date: new Date() }),
        ...(invoiceNumber !== undefined ? { invoice_number: invoiceNumber } : {}),
      });
    });

    for (const itemId of touchedItemIds) {
      const savedItem = await req.db('inv_items').where({ id: itemId }).first();
      req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, savedItem));
      req.io.to(req.company.slug).emit('mfg:assemblies_stock_changed', { itemId });
    }
    const saved = await req.db('inv_purchases').where({ id: req.params.id }).first();
    req.io.to(req.company.slug).emit('inv:purchase_updated', mapPurchase(saved));
    res.json({ ...mapPurchase(saved), exchangeRate: fxRate, exchangeRateSource: fx.source, autoExchangeRate: fx.autoRate, warnings: fx.warnings });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /purchases/:id/receive-lines — per-line partial receiving, driven by
// the Edit Purchase modal's Not Received / Partially Received / Fully
// Received controls (with a % slider for the partial case). Unlike the older
// /receive endpoint (which always force-completes every outstanding line),
// this only advances each line to the quantityReceived the caller specifies,
// and only creates a lot for the newly-received delta on that line.
// Body: { lines: [{ purchaseItemId, quantityReceived, previousQuantityReceived? }], invoiceNumber?, receivedDate? }
// receivedDate ('YYYY-MM-DD', optional, defaults to today) is the date stamped
// on every lot this call creates and, if the purchase becomes fully
// received, on the purchase itself.
// invoiceNumber is required whenever at least one line's received quantity
// goes UP (a new delivery) and is stamped on every lot this call creates —
// so each partial receipt keeps its own invoice. Pure reductions/no-ops
// don't need one.
router.post('/purchases/:id/receive-lines', async (req, res) => {
  try {
    const { lines } = req.body;
    const invoiceNumber = typeof req.body.invoiceNumber === 'string' ? req.body.invoiceNumber.trim() : '';
    if (!Array.isArray(lines) || !lines.length) return res.status(400).json({ error: 'lines is required' });
    const purchase = await req.db('inv_purchases').where({ id: req.params.id }).first();
    if (!purchase) return res.status(404).json({ error: 'Purchase not found' });
    if (purchase.status === 'cancelled') return res.status(400).json({ error: 'Purchase was cancelled.' });
    const parsedDate = parseReceivedDate(req.body.receivedDate, purchase);
    if (parsedDate.error) return res.status(400).json({ error: parsedDate.error, code: 'INVALID_RECEIVED_DATE' });
    const receivedDate = parsedDate.date; // 'YYYY-MM-DD' or null (= today)

    // Same real conversion as /receive above — worked out once, before the
    // transaction: the entered rate (body.exchangeRate), else the rate as of
    // the PO's order_date; 1 for INR.
    const fx = await resolveReceiptRate(purchase, req.body.exchangeRate);
    if (fx.error) return res.status(fx.status).json({ error: fx.error, ...(fx.code ? { code: fx.code } : {}) });
    const fxRate = fx.rate;
    const withRateColumns = await hasLotRateColumns(req);

    const existingLines = await req.db('inv_purchase_items').where({ purchase_id: req.params.id });
    const touchedItemIds = new Set();
    const increasedItemIds = new Set();

    const hasIncrease = lines.some(update => {
      const line = existingLines.find(l => l.id === update.purchaseItemId);
      if (!line) return false;
      const newReceived = Math.max(0, Math.min(Number(line.quantity_ordered), Number(update.quantityReceived || 0)));
      return newReceived > Number(line.quantity_received || 0);
    });
    if (hasIncrease && !invoiceNumber) {
      return res.status(400).json({ error: 'Invoice number is required when received quantity is increased.', code: 'INVOICE_NUMBER_REQUIRED' });
    }
    if (invoiceNumber.length > 100) return res.status(400).json({ error: 'Invoice number must be 100 characters or fewer.' });

    // Optional optimistic-concurrency guard: the caller can send the
    // quantityReceived its form was loaded with. If the line has moved since
    // (another save, another tab, a stale client cache), reject instead of
    // silently treating the stale form value as a reduction and reversing
    // stock that really was received.
    const stale = lines.find(update => {
      if (update.previousQuantityReceived === undefined || update.previousQuantityReceived === null) return false;
      const line = existingLines.find(l => l.id === update.purchaseItemId);
      return line && Number(update.previousQuantityReceived) !== Number(line.quantity_received || 0);
    });
    if (stale) {
      return res.status(409).json({ error: 'Received quantities were changed since this form was opened. Reload the purchase and try again.', code: 'RECEIVED_QUANTITY_CHANGED' });
    }

    // Optional per line: freightCost/importCharges on a `lines[]` entry —
    // this receipt's own freight/import (sql/patch_inv_stock_lots_receipt_charges.sql),
    // divided over just that line's delta (the quantity received in THIS
    // call), not its full ordered quantity. A line without them keeps using
    // its PO line's amortized share, exactly as before.
    const chargesByLine = new Map();
    const anyChargesGiven = lines.some((u) => u.freightCost !== undefined || u.importCharges !== undefined);
    if (anyChargesGiven) {
      if (!(await hasLotChargeColumns(req))) return res.status(503).json({ error: CHARGE_COLUMNS_MISSING });
      for (const update of lines) {
        const freight = parseChargeAmount(update.freightCost, 'Freight charges');
        if (freight.error) return res.status(400).json({ error: freight.error });
        const imp = parseChargeAmount(update.importCharges, 'Import charges');
        if (imp.error) return res.status(400).json({ error: imp.error });
        if (freight.value !== null || imp.value !== null) {
          chargesByLine.set(update.purchaseItemId, { freightCost: freight.value || 0, importCharges: imp.value || 0 });
        }
      }
    }

    // Same atomicity guarantee as /receive above: line update, lot
    // creation/consumption, and the purchase's resulting status all commit
    // or roll back together.
    await req.db.transaction(async (trx) => {
      for (const update of lines) {
        const line = existingLines.find(l => l.id === update.purchaseItemId);
        if (!line) continue;
        const newReceived = Math.max(0, Math.min(Number(line.quantity_ordered), Number(update.quantityReceived || 0)));
        const delta = newReceived - Number(line.quantity_received || 0);
        if (delta === 0) continue;

        if (delta > 0) {
          const lineCharge = chargesByLine.get(line.id);
          const lotId = await createLot(trx, {
            itemId: line.item_id,
            lotRef: `${purchase.po_number || purchase.id}-${line.id.slice(-6)}`,
            vendorId: purchase.vendor_id, purchaseItemId: line.id,
            quantity: delta,
            // landed cost × rate (+ rate columns, + this receipt's own freight/import if given)
            ...receiptLotCost(purchase, line, fxRate, withRateColumns, lineCharge ? { ...lineCharge, qty: delta } : null),
            receivedDate: receivedDate || new Date(), source: 'purchase',
            invoiceNumber,
          });
          await createSerialUnitsForLot(trx, { itemId: line.item_id, lotId, purchaseItemId: line.id, quantity: delta });
          increasedItemIds.add(line.item_id);
        } else {
          // Receiving was reduced (e.g. correcting an over-receipt) — consume
          // back out of that item's stock. This is a rare correction path, so
          // we accept it may touch a different (newer) lot than the one this
          // receipt originally created; recomputeItemStock keeps totals correct.
          await consumeStockFIFO(trx, line.item_id, Math.abs(delta));
          // Mirror the correction on serial units — only remove ones nobody's
          // assigned a serial to yet (an already-assigned serial reflects a
          // real physical unit someone recorded; deleting that silently would
          // be data loss, so those are left for a human to sort out by hand).
          const removable = await trx('inv_purchase_serial_units')
            .where({ item_id: line.item_id }).whereNull('serial_number')
            .orderBy('unit_number', 'desc').limit(Math.round(Math.abs(delta)));
          if (removable.length) {
            await trx('inv_purchase_serial_units').whereIn('id', removable.map(r => r.id)).delete();
          }
        }
        await trx('inv_purchase_items').where({ id: line.id }).update({ quantity_received: newReceived });
        touchedItemIds.add(line.item_id);
      }

      for (const itemId of touchedItemIds) {
        await recomputeItemStock(trx, itemId);
      }

      const refreshedLines = await trx('inv_purchase_items').where({ purchase_id: req.params.id });
      const totalOrdered = refreshedLines.reduce((s, l) => s + Number(l.quantity_ordered), 0);
      const totalReceived = refreshedLines.reduce((s, l) => s + Number(l.quantity_received || 0), 0);
      const newStatus = totalReceived <= 0 ? 'pending' : (totalReceived >= totalOrdered ? 'received' : 'partial');
      await trx('inv_purchases').where({ id: req.params.id }).update({
        status: newStatus, updated_at: new Date(),
        // On becoming received: the sent receivedDate; else keep one already
        // saved (e.g. via PATCH /purchases/:id); else today.
        ...(newStatus === 'received'
          ? (receivedDate ? { received_date: receivedDate } : purchase.received_date ? {} : { received_date: new Date() })
          : {}),
      });
    });

    const refreshedLines = await req.db('inv_purchase_items').where({ purchase_id: req.params.id });
    for (const itemId of touchedItemIds) {
      const savedItem = await req.db('inv_items').where({ id: itemId }).first();
      req.io.to(req.company.slug).emit('inv:item_updated', await mapItemWithUsage(req, savedItem));
    }
    for (const itemId of increasedItemIds) {
      req.io.to(req.company.slug).emit('mfg:assemblies_stock_changed', { itemId });
    }

    const saved = await req.db('inv_purchases').where({ id: req.params.id }).first();
    req.io.to(req.company.slug).emit('inv:purchase_updated', mapPurchase(saved));
    res.json({
      ...mapPurchase(saved), items: refreshedLines.map(mapPurchaseItem),
      exchangeRate: fxRate, exchangeRateSource: fx.source, autoExchangeRate: fx.autoRate, warnings: fx.warnings,
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// PATCH /purchases/:purchaseId/items/:itemId — edit a single purchase line's
// ordered quantity / unit cost / vendor code / lead time (not its received
// quantity — that's handled by /receive-lines to keep stock lot logic in
// one place). Blocks shrinking quantityOrdered below what's already received.
router.patch('/purchases/:purchaseId/items/:lineId', async (req, res) => {
  try {
    const line = await req.db('inv_purchase_items').where({ id: req.params.lineId, purchase_id: req.params.purchaseId }).first();
    if (!line) return res.status(404).json({ error: 'Purchase line not found' });
    const b = req.body;
    const updates = {};
    if (b.quantityOrdered !== undefined) {
      if (Number(b.quantityOrdered) < Number(line.quantity_received || 0)) {
        return res.status(400).json({ error: 'Cannot reduce ordered quantity below what has already been received' });
      }
      updates.quantity_ordered = b.quantityOrdered;
    }
    if (b.vendorItemCode !== undefined) updates.vendor_item_code = b.vendorItemCode;
    if (b.unitCost !== undefined) updates.unit_cost = b.unitCost;
    if (b.freightCost !== undefined) updates.freight_cost = b.freightCost;
    if (b.importCharges !== undefined) updates.import_charges = b.importCharges;
    if (b.leadTimeDays !== undefined) updates.lead_time_days = b.leadTimeDays;
    if (Object.keys(updates).length) await req.db('inv_purchase_items').where({ id: req.params.lineId }).update(updates);
    const saved = await req.db('inv_purchase_items').where({ id: req.params.lineId }).first();
    const savedPurchase = await req.db('inv_purchases').where({ id: req.params.purchaseId }).first();
    req.io.to(req.company.slug).emit('inv:purchase_updated', mapPurchase(savedPurchase));
    res.json(mapPurchaseItem(saved));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.delete('/purchases/:id', async (req, res) => {
  try {
    const purchase = await req.db('inv_purchases').where({ id: req.params.id }).first();
    if (!purchase) return res.status(404).json({ error: 'Purchase not found' });

    const lines = await req.db('inv_purchase_items').where({ purchase_id: req.params.id });
    const lineIds = lines.map(l => l.id);
    const lots = lineIds.length ? await req.db('inv_stock_lots').whereIn('purchase_item_id', lineIds) : [];

    // If any of this purchase's stock has already been consumed downstream
    // (built into an assembly), we can't cleanly reverse it — the
    // consumption record (mfg_assembly_items.consumed_lot_id) would be left
    // pointing at a lot whose remaining quantity no longer reflects reality,
    // and reducing quantity_remaining below zero would misrepresent stock.
    // This is a real safety boundary, not an arbitrary block: it protects
    // downstream records that legitimately depend on this stock having
    // existed, same as the sold-unit check on assembly reversal.
    const lotIds = lots.map(l => l.id);
    if (lotIds.length) {
      const consumed = await req.db('mfg_assembly_items')
        .whereIn('consumed_lot_id', lotIds)
        .whereExists(function () {
          this.select('*').from('mfg_assemblies')
            .whereRaw('mfg_assemblies.id = mfg_assembly_items.assembly_id')
            .whereNot({ status: 'reversed' });
        })
        .first();
      if (consumed) {
        return res.status(400).json({ error: 'Stock from this purchase has already been used in an active manufacturing assembly and cannot be safely removed. Reverse the assembly first if you need to undo this.' });
      }
    }

    // Any assembly this purchase was linked to (as "this PO covers that
    // on-hold assembly's shortage") loses that link when the PO is deleted —
    // unlike an assembly's own deletion, which deliberately keeps its links
    // for history, a purchase that no longer exists has nothing left to
    // track. Captured before the transaction so the affected assemblies can
    // be refreshed afterward.
    const purchaseLinks = await req.db('mfg_assembly_purchase_links').where({ purchase_id: req.params.id });
    const linkedAssemblyIds = [...new Set(purchaseLinks.map((l) => l.assembly_id))];

    await req.db.transaction(async (trx) => {
      // Reverse each line's received quantity from the item's stock, then
      // remove the lots and lines, then the purchase itself. This lets a
      // received (or partially-received) purchase actually be deleted,
      // rather than permanently blocking it — matching how assembly
      // reversal works elsewhere in the app.
      const itemIds = [...new Set(lines.map(l => l.item_id))];
      if (lotIds.length) await trx('inv_purchase_serial_units').whereIn('lot_id', lotIds).delete();
      if (lotIds.length) await trx('inv_stock_lots').whereIn('id', lotIds).delete();
      if (lineIds.length) await trx('inv_purchase_items').whereIn('id', lineIds).delete();
      await trx('mfg_assembly_purchase_links').where({ purchase_id: req.params.id }).delete();
      await trx('inv_purchases').where({ id: req.params.id }).delete();
      for (const itemId of itemIds) await recomputeItemStock(trx, itemId);
    });

    req.io.to(req.company.slug).emit('inv:purchase_deleted', { id: req.params.id });
    for (const assemblyId of linkedAssemblyIds) {
      const savedAssembly = await req.db('mfg_assemblies').where({ id: assemblyId }).first();
      if (savedAssembly) req.io.to(req.company.slug).emit('mfg:assembly_updated', mapAssembly(savedAssembly));
    }
    res.json({ success: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ── Serial units (traceability for purchased, serial_tracked items) ──────────
// Complements Manufacturing's mfg_assembly_units/serial-assignment for BUILT
// units — this is for items received as-is via a Purchase Order that are
// individually serial numbered (inv_items.serial_tracked). Rows here are
// auto-created (serial_number NULL) by /receive and /receive-lines above.

// GET /api/:slug/inventory/serial-units — grouped by item, for the
// Traceability page to list alongside Manufacturing's assembly groups.
router.get('/serial-units', async (req, res) => {
  try {
    const units = await req.db('inv_purchase_serial_units').orderBy('unit_number', 'asc');
    const itemIds = [...new Set(units.map(u => u.item_id))];
    const items = itemIds.length ? await req.db('inv_items').whereIn('id', itemIds) : [];
    const itemById = Object.fromEntries(items.map(i => [i.id, i]));

    const byItem = {};
    for (const u of units) {
      if (!byItem[u.item_id]) {
        const item = itemById[u.item_id];
        byItem[u.item_id] = { itemId: u.item_id, itemName: item?.name || 'Unknown item', units: [] };
      }
      byItem[u.item_id].units.push(mapSerialUnit(u));
    }
    res.json(Object.values(byItem));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/inventory/items/:id/serial-units — body: { serialNumber? }.
// Manual add, for stock that predates this item being marked serial_tracked
// (or any other case where a unit didn't come through /receive or
// /receive-lines) — not tied to a specific lot, unlike the auto-created rows.
router.post('/items/:id/serial-units', async (req, res) => {
  try {
    const item = await req.db('inv_items').where({ id: req.params.id }).first();
    if (!item) return res.status(404).json({ error: 'Item not found' });
    if (!item.serial_tracked) return res.status(400).json({ error: 'This item is not marked serial_tracked.' });

    const { serialNumber } = req.body;
    if (serialNumber) {
      const clash = await req.db('inv_purchase_serial_units').where({ serial_number: serialNumber }).first();
      if (clash) return res.status(400).json({ error: `Serial number "${serialNumber}" is already in use` });
      const clashAssembly = await req.db('mfg_assembly_units').where({ serial_number: serialNumber }).first();
      if (clashAssembly) return res.status(400).json({ error: `Serial number "${serialNumber}" is already in use` });
    }

    const last = await req.db('inv_purchase_serial_units').where({ item_id: item.id }).orderBy('unit_number', 'desc').first();
    const id = 'psu_' + Date.now() + Math.random().toString(36).slice(2, 6);
    await req.db('inv_purchase_serial_units').insert({
      id, item_id: item.id, lot_id: null, purchase_item_id: null,
      unit_number: last ? last.unit_number + 1 : 1, serial_number: serialNumber || null,
    });
    const saved = await req.db('inv_purchase_serial_units').where({ id }).first();
    req.io.to(req.company.slug).emit('inv:serial_unit_updated', mapSerialUnit(saved));
    res.json(mapSerialUnit(saved));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// PATCH /api/:slug/inventory/serial-units/:unitId — body: { serialNumber }.
// Uniqueness is checked against BOTH this table and mfg_assembly_units — a
// real-world serial number should never collide across the two, even though
// they're separate tables for purchased-vs-built units.
router.patch('/serial-units/:unitId', async (req, res) => {
  try {
    const { serialNumber } = req.body;
    if (serialNumber) {
      const clash = await req.db('inv_purchase_serial_units')
        .where({ serial_number: serialNumber }).andWhereNot({ id: req.params.unitId }).first();
      if (clash) return res.status(400).json({ error: `Serial number "${serialNumber}" is already in use` });
      const clashAssembly = await req.db('mfg_assembly_units').where({ serial_number: serialNumber }).first();
      if (clashAssembly) return res.status(400).json({ error: `Serial number "${serialNumber}" is already in use` });
    }
    await req.db('inv_purchase_serial_units').where({ id: req.params.unitId }).update({ serial_number: serialNumber || null });
    const saved = await req.db('inv_purchase_serial_units').where({ id: req.params.unitId }).first();
    if (!saved) return res.status(404).json({ error: 'Serial unit not found' });
    req.io.to(req.company.slug).emit('inv:serial_unit_updated', mapSerialUnit(saved));
    res.json(mapSerialUnit(saved));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ── One-time backfill ────────────────────────────────────────────────────────
// POST /api/:slug/inventory/backfill-lot-vendors
// Historical stock lots created before vendor tracking was wired through
// end-to-end may have vendor_id = NULL even though they came from a purchase
// with a known vendor (traceable via purchase_item_id -> inv_purchases).
// This fixes those in place. Safe to re-run — only touches lots that are
// currently NULL and have a resolvable vendor.
router.post('/backfill-lot-vendors', async (req, res) => {
  try {
    const orphanLots = await req.db('inv_stock_lots')
      .whereNull('vendor_id')
      .whereNotNull('purchase_item_id');
    let fixed = 0;
    for (const lot of orphanLots) {
      const purchaseItem = await req.db('inv_purchase_items').where({ id: lot.purchase_item_id }).first();
      if (!purchaseItem) continue;
      const purchase = await req.db('inv_purchases').where({ id: purchaseItem.purchase_id }).first();
      if (!purchase || !purchase.vendor_id) continue;
      await req.db('inv_stock_lots').where({ id: lot.id }).update({ vendor_id: purchase.vendor_id });
      fixed++;
    }
    res.json({ checked: orphanLots.length, fixed });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Exposed for unit testing only (test/purchaseReceiptCharges.test.js) —
// everything else still gets the router itself, exactly as before.
router.landedUnitCostInPoCurrency = landedUnitCostInPoCurrency;
router.receiptLotCost = receiptLotCost;
router.parseChargeAmount = parseChargeAmount;

module.exports = router;