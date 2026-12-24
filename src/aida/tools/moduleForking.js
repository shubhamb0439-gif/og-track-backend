const coreDb = require('../../db/core');
const jobStore = require('../jobs/jobStore');
const { MASTERADMIN_SENTINEL_MODULE } = require('../contextBuilder');
const { FORKABLE_MODULES } = require('../../utils/moduleVariantDispatch');

// Short-lived cache, same reasoning/shape as masteradminCrossTenant.js's own
// companies cache — keyed by groupId so a group admin only ever resolves
// against their own group's companies.
const companiesCacheByScope = new Map();
const COMPANIES_CACHE_MS = 60_000;

async function getCompaniesCached(groupId) {
  const key = groupId || '';
  const cached = companiesCacheByScope.get(key);
  if (cached && Date.now() - cached.at < COMPANIES_CACHE_MS) return cached.rows;
  let query = coreDb('companies').select('id', 'slug', 'name', 'group_id');
  if (groupId) query = query.where({ group_id: groupId });
  const rows = await query;
  companiesCacheByScope.set(key, { rows, at: Date.now() });
  return rows;
}

function normalizeForMatch(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Same resolution behavior as masteradminCrossTenant.js's resolveCompanySlug — exact match first, then a normalized slug/name fallback. */
async function resolveCompanySlug(rawSlug, groupId) {
  const companies = await getCompaniesCached(groupId);
  if (companies.some((c) => c.slug === rawSlug)) return rawSlug;
  const normalizedInput = normalizeForMatch(rawSlug);
  const match = companies.find((c) => normalizeForMatch(c.slug) === normalizedInput || normalizeForMatch(c.name) === normalizedInput);
  return match ? match.slug : null;
}

/**
 * Bespoke per-company module forking — both super_admin AND group_admin can
 * request a fork (unlike devops.js's tools, this has NO requiredAdminRole:
 * a group admin asking to customize a module for one of their own group's
 * companies is exactly the use case this was built for). Merging is never
 * part of this tool — approving/rejecting/checking status all go through
 * the EXISTING dev_approve_job/dev_reject_job/dev_get_job_status/
 * dev_revise_job tools (devops.js), unchanged and still super_admin-only for
 * approve/reject — a group admin can open the PR, but only super_admin or
 * the OG Track team (manually on GitHub) can ever merge it.
 */
module.exports = [
  {
    name: 'fork_module',
    category: 'Developer Tools',
    description:
      'Ask AIDA to build a BESPOKE, per-company COPY of an existing base module (e.g. Inventory) — ' +
      'edits ONLY the copy, never the shared base module every other company depends on. Use this ' +
      '(not create_module/dev_repo_fix) whenever the request is "change module X, but only for company ' +
      'Y" rather than "build something brand new" or "fix a bug everywhere". Clones the backend repo into ' +
      'a disposable sandbox, copies the base module\'s route file, runs a guardrailed coding agent on the ' +
      'copy ONLY (new-files-only, no exceptions — not even this repo\'s own registration files), and if ' +
      'successful opens a real PR for review. Once a super_admin or the OG Track team approves it (via ' +
      'dev_approve_job — NOT this tool), the target company starts running the bespoke copy and its own ' +
      "real tenant database is provisioned with any new schema the copy needs. Backend-only for now — " +
      "doesn't fork frontend screens, so this is best for requests that don't need a different UI (a " +
      'custom field, a different business rule/calculation, an extra validation). Runs as a background ' +
      'job — returns a job id immediately; call dev_get_job_status with that id to check progress, or ' +
      'dev_revise_job to tweak the open PR before approval.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    // The MCP connector uses repo_fork_module_file instead (codingAgentRaw.js)
    // — the admin's own Claude copies and edits the variant file directly
    // rather than delegating the whole fork to this job queue.
    hiddenFromMcp: true,
    inputSchema: {
      type: 'object',
      properties: {
        baseModuleKey: {
          type: 'string',
          enum: Object.keys(FORKABLE_MODULES),
          description: 'Which existing base module to fork a bespoke copy of.',
        },
        companySlug: { type: 'string', description: 'The target company — slug, or its plain name (resolved the same way masteradmin_* tools resolve one).' },
        instructions: { type: 'string', description: 'What should be different about this company\'s own copy, in plain language.' },
      },
      required: ['baseModuleKey', 'companySlug', 'instructions'],
    },
    async handler(context, { baseModuleKey, companySlug, instructions }) {
      if (!FORKABLE_MODULES[baseModuleKey]) {
        return { error: `"${baseModuleKey}" is not a forkable module. Forkable modules: ${Object.keys(FORKABLE_MODULES).join(', ')}` };
      }
      const groupId = context.adminRole === 'group_admin' ? context.groupId : null;
      const resolvedSlug = await resolveCompanySlug(companySlug, groupId);
      if (!resolvedSlug) {
        const companies = await getCompaniesCached(groupId);
        return { error: `No company matches "${companySlug}". ${groupId ? 'Companies in your group: ' : 'Companies: '}${companies.map((c) => `${c.name} (slug: ${c.slug})`).join(', ')}` };
      }

      const job = await jobStore.createJob({
        kind: 'fork_module',
        companySlug: resolvedSlug,
        createdByUserId: context.userId,
        payload: { baseModuleKey, companySlug: resolvedSlug, instructions },
      });
      return {
        jobId: job.id,
        status: job.status,
        message: `Started forking a bespoke copy of "${baseModuleKey}" for "${resolvedSlug}" (job ${job.id}). This runs in the background and can take a while — ask me to check on it in a bit. Once it's awaiting approval, only a super_admin or the OG Track team can actually merge it.`,
      };
    },
  },
];
