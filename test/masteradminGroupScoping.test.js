const { test } = require('node:test');
const assert = require('node:assert/strict');

// Regression coverage for the groups feature (dbo.groups,
// ogtrack-sql-schema/core/02_platform_groups.sql): a group_admin's AIDA
// session must only ever resolve/see companies in their OWN group through
// src/aida/tools/masteradminCrossTenant.js — the one place that queries
// OGCore directly instead of going through the already-scoped
// GET /masteradmin/companies route (src/routes/masteradmin.js).
//
// Same fake-coreDb-via-require-cache technique as
// masteradminCrossTenant.test.js, extended to support the .where(...)
// chaining resolveCompanySlug's groupId scoping now relies on.

const corePath = require.resolve('../src/db/core');
const originalCoreDbCacheEntry = require.cache[corePath];

function thenableRows(rows) {
  return {
    where: (filter) => thenableRows(rows.filter((r) => Object.entries(filter).every(([k, v]) => r[k] === v))),
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
  };
}

function installFakeCoreDb(companies) {
  const fakeCoreDb = (table) => ({
    select: (..._cols) => thenableRows(table === 'companies' ? companies : []),
  });
  require.cache[corePath] = { id: corePath, filename: corePath, loaded: true, exports: fakeCoreDb };
  delete require.cache[require.resolve('../src/aida/tools/masteradminCrossTenant')];
}

function restoreCoreDb() {
  if (originalCoreDbCacheEntry) require.cache[corePath] = originalCoreDbCacheEntry;
  else delete require.cache[corePath];
  delete require.cache[require.resolve('../src/aida/tools/masteradminCrossTenant')];
}

const COMPANIES = [
  { slug: 'cajo', name: 'CAJO', group_id: 'group-ogp' },
  { slug: 'sitara', name: 'Sitara Drapes', group_id: 'group-ogp' },
  { slug: 'sai', name: 'SAI', group_id: 'group-10q' },
];

test('a group_admin context only resolves companies in its own group', async () => {
  installFakeCoreDb(COMPANIES);
  let tools, tool;
  try {
    tools = require('../src/aida/tools/masteradminCrossTenant');
    tool = tools.find((t) => t.name === 'masteradmin_attendance_get_late_employees');
  } finally {
    restoreCoreDb();
  }
  assert.ok(tool, 'expected masteradmin_attendance_get_late_employees to be registered');

  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify([]) });
  try {
    const groupAdminContext = {
      kind: 'masteradmin', userId: 'admin-1', authHeader: 'Bearer x',
      adminRole: 'group_admin', groupId: 'group-ogp',
    };

    // In-group company: resolves fine.
    const ok = await tool.handler(groupAdminContext, { companySlug: 'cajo', date: '2026-08-19' });
    assert.ok(!ok.error, `expected cajo to resolve for group-ogp, got error: ${ok.error}`);

    // Out-of-group company: must NOT resolve, even though it's a real company.
    const blocked = await tool.handler(groupAdminContext, { companySlug: 'sai', date: '2026-08-19' });
    assert.ok(blocked.error, 'expected sai to be rejected for a group-ogp admin');
    assert.ok(!blocked.error.includes('SAI'), 'the "valid companies" list in the error must not leak sai to a group-ogp admin');
    assert.ok(blocked.error.includes('CAJO') || blocked.error.includes('Sitara'), 'the "valid companies" list should still show this admin\'s own group\'s companies');
  } finally {
    global.fetch = originalFetch;
  }
});

test('a super_admin (or a pre-groups context with no adminRole) still resolves every company', async () => {
  installFakeCoreDb(COMPANIES);
  let tools, tool;
  try {
    tools = require('../src/aida/tools/masteradminCrossTenant');
    tool = tools.find((t) => t.name === 'masteradmin_attendance_get_late_employees');
  } finally {
    restoreCoreDb();
  }

  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify([]) });
  try {
    const superAdminContext = { kind: 'masteradmin', userId: 'admin-2', authHeader: 'Bearer x' }; // no adminRole at all
    const result = await tool.handler(superAdminContext, { companySlug: 'sai', date: '2026-08-19' });
    assert.ok(!result.error, `expected an unscoped context to still resolve sai, got error: ${result.error}`);
  } finally {
    global.fetch = originalFetch;
  }
});
