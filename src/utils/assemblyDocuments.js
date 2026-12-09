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
  id: r.id, assemblyId: r.assembly_id,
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
async function documentCountsByAssembly(db, assemblyIds, { onError } = {}) {
  const map = new Map();
  if (!assemblyIds.length) return map;
  let rows;
  try {
    rows = await db('mfg_assembly_documents').whereIn('assembly_id', assemblyIds).select('assembly_id');
  } catch (e) {
    if (onError) onError(e);
    return map; // fail-soft: every assembly just shows 0 documents
  }
  for (const r of rows) map.set(r.assembly_id, (map.get(r.assembly_id) || 0) + 1);
  return map;
}

// Every document for ONE assembly, newest first, mapped to the frontend
// shape. Fails soft to an empty array — see module doc comment above.
async function documentsForAssembly(db, assemblyId, { onError } = {}) {
  try {
    const rows = await db('mfg_assembly_documents').where({ assembly_id: assemblyId }).orderBy('created_at', 'desc');
    return rows.map(mapAssemblyDocument);
  } catch (e) {
    if (onError) onError(e);
    return [];
  }
}

module.exports = { mapAssemblyDocument, documentCountsByAssembly, documentsForAssembly };
