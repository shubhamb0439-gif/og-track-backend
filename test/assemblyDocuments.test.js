const { test } = require('node:test');
const assert = require('node:assert/strict');
const { documentCountsByAssembly, documentsForAssembly, documentsByUnit, documentsForUnit } = require('../src/utils/assemblyDocuments');

// Regression coverage for the #75 "Assembly documents" incident: a tenant
// whose database hadn't had sql/patch_mfg_assembly_documents.sql run yet
// got a 500 on GET /manufacturing/assemblies (the whole list, not just the
// documents part), because the document-count query wasn't allowed to fail
// independently of the rest of the response. These helpers must always
// degrade to "0 documents" / "no documents" instead.

// Minimal fake knex: `db('table')` returns a chainable builder, same as real
// knex — .where/.whereIn/.select/.orderBy are synchronous configuration and
// only `.then` (what `await` calls) actually "runs" the query, so a
// simulated failure surfaces the same way a real dropped-connection or
// missing-table error would (at await time, regardless of which chain
// methods were called first).
function fakeDb(rowsByTable, { throwFor } = {}) {
  return (table) => {
    let rows = rowsByTable[table] || [];
    const builder = {
      whereIn(col, vals) { rows = rows.filter((r) => vals.includes(r[col])); return builder; },
      where(cond) { rows = rows.filter((r) => Object.entries(cond).every(([k, v]) => r[k] === v)); return builder; },
      whereNull(col) { rows = rows.filter((r) => r[col] == null); return builder; },
      select() { return builder; },
      orderBy() { return builder; },
      then(resolve, reject) {
        if (throwFor === table) return Promise.resolve().then(() => reject(new Error(`simulated failure reading ${table}`)));
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return builder;
  };
}

test('documentCountsByAssembly counts multiple documents per assembly exactly once each', async () => {
  const db = fakeDb({
    mfg_assembly_documents: [
      { assembly_id: 'asm_1' }, { assembly_id: 'asm_1' }, { assembly_id: 'asm_1' },
      { assembly_id: 'asm_2' },
    ],
  });
  const map = await documentCountsByAssembly(db, ['asm_1', 'asm_2', 'asm_3']);
  assert.equal(map.size, 2); // asm_3 has no documents -> simply absent, not a 0 entry
  assert.equal(map.get('asm_1'), 3);
  assert.equal(map.get('asm_2'), 1);
  assert.equal(map.get('asm_3') || 0, 0);
  assert.equal(typeof map.get('asm_1'), 'number'); // never a string count
});

test('documentCountsByAssembly returns an empty map (not a throw) for no ids', async () => {
  const db = fakeDb({});
  const map = await documentCountsByAssembly(db, []);
  assert.equal(map.size, 0);
});

test('documentCountsByAssembly fails soft to an empty map when the query throws, and reports the error', async () => {
  const db = fakeDb({}, { throwFor: 'mfg_assembly_documents' });
  let reported = null;
  const map = await documentCountsByAssembly(db, ['asm_1'], { onError: (e) => { reported = e; } });
  assert.equal(map.size, 0);
  assert.ok(reported instanceof Error);
});

test('documentsForAssembly maps rows to the frontend shape, newest first as given by the query', async () => {
  const db = fakeDb({
    mfg_assembly_documents: [
      { id: 'mad_1', assembly_id: 'asm_1', file_url: 'https://x/a.pdf', file_name: 'a.pdf', file_type: 'application/pdf', file_size: 10, created_by: 'u1', created_at: '2026-01-01' },
    ],
  });
  const docs = await documentsForAssembly(db, 'asm_1');
  assert.deepEqual(docs, [
    { id: 'mad_1', assemblyId: 'asm_1', assemblyUnitId: null, fileUrl: 'https://x/a.pdf', fileName: 'a.pdf', fileType: 'application/pdf', fileSize: 10, createdBy: 'u1', createdAt: '2026-01-01' },
  ]);
});

test('documentsForAssembly excludes per-unit documents — only batch-level (assembly_unit_id null) rows count', async () => {
  const db = fakeDb({
    mfg_assembly_documents: [
      { id: 'mad_1', assembly_id: 'asm_1', assembly_unit_id: null, file_url: 'https://x/batch.pdf', file_name: 'batch.pdf' },
      { id: 'mad_2', assembly_id: 'asm_1', assembly_unit_id: 'unit_1', file_url: 'https://x/unit.pdf', file_name: 'unit.pdf' },
    ],
  });
  const docs = await documentsForAssembly(db, 'asm_1');
  assert.equal(docs.length, 1);
  assert.equal(docs[0].id, 'mad_1');
});

test('documentsForAssembly fails soft to [] when the query throws, and reports the error', async () => {
  const db = fakeDb({}, { throwFor: 'mfg_assembly_documents' });
  let reported = null;
  const docs = await documentsForAssembly(db, 'asm_1', { onError: (e) => { reported = e; } });
  assert.deepEqual(docs, []);
  assert.ok(reported instanceof Error);
});

test('documentsForUnit returns only that unit\'s own documents, mapped to the frontend shape', async () => {
  const db = fakeDb({
    mfg_assembly_documents: [
      { id: 'mad_1', assembly_id: 'asm_1', assembly_unit_id: 'unit_1', file_url: 'https://x/u1.pdf', file_name: 'u1.pdf', created_at: '2026-01-02' },
      { id: 'mad_2', assembly_id: 'asm_1', assembly_unit_id: 'unit_2', file_url: 'https://x/u2.pdf', file_name: 'u2.pdf', created_at: '2026-01-01' },
    ],
  });
  const docs = await documentsForUnit(db, 'unit_1');
  assert.equal(docs.length, 1);
  assert.equal(docs[0].id, 'mad_1');
  assert.equal(docs[0].assemblyUnitId, 'unit_1');
});

test('documentsForUnit fails soft to [] when the query throws, and reports the error', async () => {
  const db = fakeDb({}, { throwFor: 'mfg_assembly_documents' });
  let reported = null;
  const docs = await documentsForUnit(db, 'unit_1', { onError: (e) => { reported = e; } });
  assert.deepEqual(docs, []);
  assert.ok(reported instanceof Error);
});

test('documentsByUnit groups documents per unit id, and a unit with none is simply absent', async () => {
  const db = fakeDb({
    mfg_assembly_documents: [
      { id: 'mad_1', assembly_id: 'asm_1', assembly_unit_id: 'unit_1', file_url: 'https://x/u1a.pdf', file_name: 'u1a.pdf' },
      { id: 'mad_2', assembly_id: 'asm_1', assembly_unit_id: 'unit_1', file_url: 'https://x/u1b.pdf', file_name: 'u1b.pdf' },
      { id: 'mad_3', assembly_id: 'asm_1', assembly_unit_id: 'unit_2', file_url: 'https://x/u2.pdf', file_name: 'u2.pdf' },
    ],
  });
  const map = await documentsByUnit(db, ['unit_1', 'unit_2', 'unit_3']);
  assert.equal(map.size, 2); // unit_3 has none -> simply absent
  assert.equal(map.get('unit_1').length, 2);
  assert.equal(map.get('unit_2').length, 1);
  assert.deepEqual(map.get('unit_3') || [], []);
});

test('documentsByUnit returns an empty map (not a throw) for no ids', async () => {
  const db = fakeDb({});
  const map = await documentsByUnit(db, []);
  assert.equal(map.size, 0);
});

test('documentsByUnit fails soft to an empty map when the query throws, and reports the error', async () => {
  const db = fakeDb({}, { throwFor: 'mfg_assembly_documents' });
  let reported = null;
  const map = await documentsByUnit(db, ['unit_1'], { onError: (e) => { reported = e; } });
  assert.equal(map.size, 0);
  assert.ok(reported instanceof Error);
});
