// Shared row-mapper for dbo.mfg_assemblies, used by both routes/manufacturing.js
// (the canonical owner) and routes/inventory.js (which needs to emit the exact
// same 'mfg:assembly_updated' socket shape when a purchase-link changes an
// on-hold assembly's linked-purchases, without duplicating/drifting from the
// real mapper).
function parsePendingDetails(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return {
      serialNumbers: Array.isArray(parsed.serialNumbers) ? parsed.serialNumbers : [],
      componentSerials: parsed.componentSerials && typeof parsed.componentSerials === 'object' ? parsed.componentSerials : {},
      // Set only when this specific assembly's component list was edited away
      // from its BOM's own lines at creation time (components added/removed/
      // requantified just for this build — see POST /assemblies'
      // `componentOverrides`). Empty/absent means "use the BOM's lines
      // as-is", same as before this feature existed.
      componentOverrides: Array.isArray(parsed.componentOverrides) ? parsed.componentOverrides : [],
    };
  } catch {
    return null;
  }
}

// 'YYYY-MM-DD' from a DATE/DATETIME value (mssql returns DATE columns as UTC
// midnight, so the UTC date is the stored date) or a date string.
function toDateOnly(v) {
  if (!v) return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

const mapAssembly = (r) => r && ({
  // assembly_date is the date the user picked; older rows saved before that
  // column existed fall back to the date they were created.
  assemblyDate: toDateOnly(r.assembly_date) || toDateOnly(r.created_at),
  id: r.id, assemblyNumber: r.assembly_number, name: r.name,
  bomId: r.bom_id, productItemId: r.product_item_id,
  quantityBuilt: Number(r.quantity_built),
  unitCost: r.unit_cost != null ? Number(r.unit_cost) : null,
  totalCost: r.total_cost != null ? Number(r.total_cost) : null,
  customerPoNumber: r.customer_po_number,
  status: r.status, notes: r.notes,
  pendingDetails: parsePendingDetails(r.pending_details),
  builtAt: r.built_at || null,
  // Set when created together with other BOMs (POST /assemblies/batch).
  batchId: r.batch_id || null, batchName: r.batch_name || null,
  createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

module.exports = { parsePendingDetails, mapAssembly, toDateOnly };
