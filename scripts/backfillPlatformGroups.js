/**
 * One-time backfill for the groups feature (dbo.groups,
 * ogtrack-sql-schema/core/02_platform_groups.sql): creates the real groups
 * from the architecture diagram and assigns today's companies to them.
 *
 *   - "ogp" (OG Plus group)  -> OG Plus Services (ogplus), Sitara Drapes
 *                               (sitara), CAJO (cajo)
 *   - "10q"                  -> created empty, ready for future companies
 *                               (nothing live yet)
 *
 * Idempotent / safe to re-run: looks each group up by slug first (creates
 * only if missing) and only updates a company's group_id when it isn't
 * already set to the right group — running this twice is a no-op the
 * second time.
 *
 * Operates on OGCore itself (not a tenant database) — unlike this repo's
 * other backfill scripts, there's no per-tenant loop here.
 *
 * Dry run by default — prints what it WOULD do and writes nothing.
 * Pass --apply to actually write.
 *
 * Usage (run from the backend folder):
 *   node scripts/backfillPlatformGroups.js           (dry run)
 *   node scripts/backfillPlatformGroups.js --apply    (writes changes)
 */
require('dotenv').config();
const coreDb = require('../src/db/core');

// slug -> { name, companySlugs }
const GROUPS = {
  ogp: { name: 'OG Plus Group', companySlugs: ['ogplus', 'sitara', 'cajo'] },
  '10q': { name: '10Q', companySlugs: [] },
};

async function run() {
  const apply = process.argv.includes('--apply');
  console.log(apply ? 'APPLY MODE - this will write changes.' : 'DRY RUN - no changes will be written. Re-run with --apply to actually fix.');
  console.log('');

  let anyErrors = false;

  for (const [slug, { name, companySlugs }] of Object.entries(GROUPS)) {
    let group = await coreDb('groups').where({ slug }).first();
    if (!group) {
      console.log(`group "${slug}" (${name}): does not exist yet — would create it.`);
      if (apply) {
        await coreDb('groups').insert({ name, slug, status: 'active' });
        group = await coreDb('groups').where({ slug }).first();
        console.log(`  CREATED (id ${group.id})`);
      }
    } else {
      console.log(`group "${slug}" (${name}): already exists (id ${group.id}) — skipping creation.`);
    }

    if (!companySlugs.length) {
      console.log(`  no companies to assign to "${slug}".`);
      console.log('');
      continue;
    }

    for (const companySlug of companySlugs) {
      const company = await coreDb('companies').where({ slug: companySlug }).first();
      if (!company) {
        anyErrors = true;
        console.log(`  company "${companySlug}": NOT FOUND — skipped. Check the slug.`);
        continue;
      }
      const groupId = group ? group.id : null; // null only in dry run when the group doesn't exist yet
      if (company.group_id === groupId) {
        console.log(`  company "${companySlug}": already in "${slug}" — skipping.`);
        continue;
      }
      console.log(`  company "${companySlug}": group_id ${company.group_id || 'none'} -> ${groupId || `"${slug}" (not yet created)`}`);
      if (apply) {
        await coreDb('companies').where({ id: company.id }).update({ group_id: groupId, updated_at: new Date() });
        console.log('    APPLIED');
      }
    }
    console.log('');
  }

  console.log(apply ? 'Backfill complete.' : 'Dry run complete - review the numbers above, then re-run with --apply.');
  process.exit(anyErrors ? 1 : 0);
}

run().catch((e) => { console.error('Backfill script failed:', e); process.exit(1); });
