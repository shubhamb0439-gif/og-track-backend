const coreDb = require('../db/core');
const { provisionModulesForExistingCompany } = require('./provisioning');

/**
 * What "a bespoke module fork just got merged" actually means for a company:
 * write companies.module_overrides, and if the fork added a new schema file,
 * provision it against that company's REAL tenant DB. Extracted out of
 * src/aida/jobs/jobKinds/forkModule.js's resume() so both that (in-house
 * AIDA chat, job-queue) path and the MCP connector's repo_merge_pr tool
 * (src/aida/tools/codingAgentRaw.js) call the exact same finishing logic
 * instead of two copies drifting apart.
 *
 * Throws on failure — callers are expected to already be inside their own
 * try/catch and decide how to report a partial failure (merge succeeded, but
 * this step didn't) to their own caller (job status vs. an MCP tool result).
 */
async function finalizeModuleFork({ companyId, baseModuleKey, variantRouteFile, variantSchemaFile }) {
  const company = await coreDb('companies').where({ id: companyId }).first();
  if (!company) {
    throw new Error('Merged, but the target company no longer exists — module_overrides was not written.');
  }
  let overrides;
  try { overrides = JSON.parse(company.module_overrides || '{}'); } catch { overrides = {}; }
  overrides[baseModuleKey] = { routeFile: variantRouteFile, schemaFile: variantSchemaFile || null };
  await coreDb('companies').where({ id: companyId }).update({ module_overrides: JSON.stringify(overrides), updated_at: new Date() });

  if (variantSchemaFile) {
    const enabledModules = JSON.parse(company.enabled_modules || '[]');
    const freshCompany = { ...company, module_overrides: JSON.stringify(overrides) };
    await provisionModulesForExistingCompany(freshCompany, enabledModules);
  }

  return { company, override: overrides[baseModuleKey] };
}

module.exports = { finalizeModuleFork };
