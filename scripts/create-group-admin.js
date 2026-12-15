/**
 * One-time / testing script to create a group-scoped admin account, without
 * needing an existing super-admin session to call POST
 * /api/masteradmin/groups/:id/admins (same bootstrapping role as
 * scripts/create-masteradmin.js, which does the same for the very first
 * super admin). Requires ogtrack-sql-schema/core/02_platform_groups.sql and
 * scripts/backfillPlatformGroups.js to have already been run, so the target
 * group actually exists.
 *
 * Run from the backend folder, e.g.:
 *   GA_GROUP_SLUG=ogp GA_NAME="OG Group Admin" GA_EMAIL=ogp-admin@ogplus.com GA_PASSWORD=Admin@1234 node scripts/create-group-admin.js
 *
 * Then log in with that email/password at POST /api/masteradmin/login —
 * the returned token's adminRole will be "group_admin" and groupId will be
 * this group's id, and GET /api/masteradmin/companies will only ever return
 * that group's companies.
 */
require('dotenv').config();
const coreDb = require('../src/db/core');
const { hashPassword } = require('../src/utils/auth');

const GROUP_SLUG = process.env.GA_GROUP_SLUG;
const NAME = process.env.GA_NAME || 'Group Admin';
const EMAIL = process.env.GA_EMAIL;
const PASSWORD = process.env.GA_PASSWORD;

(async () => {
  try {
    if (!GROUP_SLUG || !EMAIL || !PASSWORD) {
      console.error('Usage: GA_GROUP_SLUG=<slug> GA_EMAIL=<email> GA_PASSWORD=<password> [GA_NAME="..."] node scripts/create-group-admin.js');
      process.exitCode = 1;
      return;
    }
    const group = await coreDb('groups').where({ slug: GROUP_SLUG }).first();
    if (!group) {
      console.error(`✗ No group found for slug "${GROUP_SLUG}" — run scripts/backfillPlatformGroups.js --apply first (or create it via POST /api/masteradmin/groups).`);
      process.exitCode = 1;
      return;
    }
    const existing = await coreDb('platform_admins').where({ email: EMAIL.toLowerCase() }).first();
    if (existing) {
      console.log(`✓ An admin with this email already exists: ${EMAIL} (role: ${existing.role || 'super_admin'}, group_id: ${existing.group_id || 'none'})`);
      return;
    }
    const password_hash = await hashPassword(PASSWORD);
    await coreDb('platform_admins').insert({
      name: NAME, email: EMAIL.toLowerCase(), password_hash, status: 'active',
      role: 'group_admin', group_id: group.id,
    });
    console.log(`\n✓ Group admin created for group "${group.name}" (${group.slug})`);
    console.log(`  Email:    ${EMAIL}`);
    console.log(`  Password: ${PASSWORD}`);
    console.log(`  → Log in at POST /api/masteradmin/login with these credentials.\n`);
  } catch (e) {
    console.error('✗ Failed:', e.message);
    process.exitCode = 1;
  } finally {
    await coreDb.destroy();
  }
})();
