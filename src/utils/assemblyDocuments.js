/**
 * Document lookups for assemblies (src/routes/manufacturing.js's #75
 * feature) — deliberately FAIL-SOFT. mfg_assembly_documents
 * (sql/patch_mfg_assembly_documents.sql) is a late addition to this table's
 * history; a tenant whose database hasn't had that patch run yet, or any
 * other transient error reading this table, must degrade to "no documents"
 * rather than take down the whole Assembly list or detail page — the
 * documents feature is a nice-to-have on top of the Assembly page, never a
 * dependency of it.
 */

const mapAssemblyDocument = (r) => r && ({
  id: r.id, assemblyId: r.assembly_id, assemblyUnitId: r.assembly_unit_id || null,
  fileUrl: r.file_url, fileName: r.file_name, fileType: r.file_type || null,
  fileSize: r.file_size != null ? Number(r.file_size) : null,
  createdBy: r.created_by, createdAt: r.created_at,
});

// One query for every assembly id given. Returns Map(assemblyId -> count) —
// an id with no documents is simply absent, so callers read it with
// `map.get(id) || 0`. A correlated count per row, never a join, so there is
// no way for this to duplicate or inflate an assembly row or another
// aggregate computed alongside it (shortages, linkedPurchases, etc.) in the
// same list response.
//
// Counts only BATCH-level documents (assembly_unit_id IS NULL) — a per-unit
// document (see documentsByUnit/documentsForUnit below) is a separate,
// narrower attachment and must not inflate the batch's own document badge.
async function documentCountsByAssembly(db, assemblyIds, { onError } = {}) {
  const map = new Map();
  if (!assemblyIds.length) return map;
  let rows;
  try {
    rows = await db('mfg_assembly_documents').whereIn('assembly_id', assemblyIds).whereNull('assembly_unit_id').select('assembly_id');
  } catch (e) {
    if (onError) onError(e);
    return map; // fail-soft: every assembly just shows 0 documents
  }
  for (const r of rows) map.set(r.assembly_id, (map.get(r.assembly_id) || 0) + 1);
  return map;
}

// Every BATCH-level document for ONE assembly, newest first, mapped to the
// frontend shape. Excludes per-unit documents — same reasoning as
// documentCountsByAssembly above. Fails soft to an empty array — see module
// doc comment above.
async function documentsForAssembly(db, assemblyId, { onError } = {}) {
  try {
    const rows = await db('mfg_assembly_documents').where({ assembly_id: assemblyId }).whereNull('assembly_unit_id').orderBy('created_at', 'desc');
    return rows.map(mapAssemblyDocument);
  } catch (e) {
    if (onError) onError(e);
    return [];
  }
}

// Every document for a batch of UNITS, grouped by unit id — used when
// rendering a whole assembly's unit list (GET /assemblies/:id) so each unit
// can show its own attached documents in ONE query instead of one per unit.
// Returns Map(assemblyUnitId -> array of documents); a unit with none is
// simply absent, so callers read it with `map.get(id) || []`.
async function documentsByUnit(db, assemblyUnitIds, { onError } = {}) {
  const map = new Map();
  if (!assemblyUnitIds.length) return map;
  let rows;
  try {
    rows = await db('mfg_assembly_documents').whereIn('assembly_unit_id', assemblyUnitIds).orderBy('created_at', 'desc');
  } catch (e) {
    if (onError) onError(e);
    return map;
  }
  for (const r of rows) {
    const list = map.get(r.assembly_unit_id) || [];
    list.push(mapAssemblyDocument(r));
    map.set(r.assembly_unit_id, list);
  }
  return map;
}

// Every document for ONE unit, newest first — used by GET /units/:serial
// (a single-unit traceability lookup, not worth a batched query for). Fails
// soft to an empty array — same reasoning as documentsForAssembly above.
async function documentsForUnit(db, assemblyUnitId, { onError } = {}) {
  try {
    const rows = await db('mfg_assembly_documents').where({ assembly_unit_id: assemblyUnitId }).orderBy('created_at', 'desc');
    return rows.map(mapAssemblyDocument);
  } catch (e) {
    if (onError) onError(e);
    return [];
  }
}

module.exports = { mapAssemblyDocument, documentCountsByAssembly, documentsForAssembly, documentsByUnit, documentsForUnit };
