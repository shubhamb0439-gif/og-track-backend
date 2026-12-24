const config = require('../../../config');
const coreDb = require('../../../db/core');
const { createSandbox } = require('../../codingAgent/sandbox');
const { runCommand, listFiles, readFile, writeFile, fileExists } = require('../../codingAgent/tools');
const { snapshotExistingFiles, verifyChangesAllowed } = require('../../codingAgent/moduleGuardrails');
const { runModuleBuilderAgent } = config.aida.codingAgent.provider === 'anthropic'
  ? require('../../codingAgent/providers/anthropicModuleBuilder')
  : require('../../codingAgent/providers/moduleBuilder');
const vpsCodingAgentClient = require('../../codingAgent/vpsCodingAgentClient');
const {
  createBranch, commitAll, pushBranch, openPullRequest,
  mergePullRequest, closePullRequest,
} = require('../../codingAgent/github');
const { FORKABLE_MODULES } = require('../../../utils/moduleVariantDispatch');
const { provisionModulesForExistingCompany } = require('../../../utils/provisioning');

/**
 * Bespoke per-company module forking — "AIDA, change Inventory for Cajo
 * without touching it for everyone else." See the plan this was built from
 * (ogtrack-sql-schema/core/patch_24_company_module_overrides.sql,
 * src/utils/moduleVariantDispatch.js) for the full design.
 *
 * Modeled directly on createModule.js's sandbox/guardrail/PR/preview
 * pattern, with one deliberate difference: this job is strictly
 * new-files-only with NO insert-only exception at all (not even
 * src/server.js/provisioning.js, which createModule.js's agent may append a
 * line to) — a bespoke fork should never need to touch either, since the
 * dispatch wrapper and provisioning hook that make it work are already-built
 * generic infrastructure, not something each fork re-registers.
 *
 * Backend-only in this first pass — deliberately not forking frontend
 * screens yet. Unlike a brand-new module (create_module), which always
 * needs new UI, most realistic bespoke-fork requests (a custom field, a
 * different reorder-point calculation, an extra validation rule) don't
 * change the API's request/response shape at all, so the existing shared
 * frontend keeps working unmodified. If a fork genuinely needs its own UI
 * too, that's a fast-follow on this same job kind, not a reason to block
 * everything else on solving "how do you mechanically find the frontend
 * files for module X" first.
 */

function sanitizeSlugPart(s) {
  return String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

async function nextVariantScriptNumber(backendSandboxDir) {
  let entries = [];
  try {
    entries = await listFiles(backendSandboxDir, 'ogtrack-sql-schema/tenant/variants', { recursive: false });
  } catch {
    return '01';
  }
  const numbers = entries
    .map((f) => /^(\d+)_/.exec(f.split('/').pop()))
    .filter(Boolean)
    .map((m) => parseInt(m[1], 10));
  const next = (numbers.length ? Math.max(...numbers) : 0) + 1;
  return String(next).padStart(2, '0');
}

function buildForkTask({ baseModuleKey, variantRouteFile, companyName, instructions, nextNumber, variantSchemaPrefix }) {
  return `A bespoke, per-company COPY of the "${baseModuleKey}" module has already been created for you at
${variantRouteFile} — right now it is byte-for-byte identical to the shared base module
(src/routes/${baseModuleKey}.js, or wherever that module's real file is — do not re-copy it, the copy
already exists).

Edit ONLY ${variantRouteFile} to satisfy the request below, for the "${companyName}" company. Do NOT
modify the original base module file, or any other existing file — every other company still depends
on the base module running exactly as it does today, completely unaffected by this change.

Requested changes:
${instructions}

If this genuinely needs new database columns/tables, create ONE brand-new, additive-only schema file
at ogtrack-sql-schema/tenant/variants/${nextNumber}_${variantSchemaPrefix}.sql (read a couple of
existing files in ogtrack-sql-schema/tenant/ first to match table-naming and dbo. schema conventions
exactly — CREATE TABLE / ADD COLUMN only, never DROP/ALTER...DROP/TRUNCATE). Do not touch any other
schema file.

Do NOT touch src/server.js or src/utils/provisioning.js — this bespoke copy is wired in by existing
infrastructure once approved, not by registering a new module yourself. Do not add a sidebar entry or
touch frontend navigation — this is a backend-only change; the existing frontend keeps calling the
exact same API path unchanged.`;
}

function vpsGuardrailReminder() {
  return `\n\nIMPORTANT — a hard rule, mechanically checked after you finish (not just a style preference): you may ONLY create brand-new files for this task (your pre-made copy counts as new — editing IT is fine). Do NOT modify, rewrite, or delete any file that already existed in this repository before this task started, with NO exceptions whatsoever — not even src/server.js or src/utils/provisioning.js. Touching any such file will cause this entire change to be automatically rejected before a human ever reviews it — none of your work would be merged.`;
}

module.exports = {
  async run(job, { appendEvent, updateStatus }) {
    const { baseModuleKey, companySlug, instructions } = job.payload || {};
    if (!baseModuleKey || !FORKABLE_MODULES[baseModuleKey]) {
      await updateStatus(job.id, 'failed', {
        errorMessage: `"${baseModuleKey}" is not a forkable module key. Forkable: ${Object.keys(FORKABLE_MODULES).join(', ')}`,
      });
      return;
    }
    if (!companySlug) {
      await updateStatus(job.id, 'failed', { errorMessage: 'Missing companySlug in job payload.' });
      return;
    }
    if (!instructions || !String(instructions).trim()) {
      await updateStatus(job.id, 'failed', { errorMessage: 'Missing instructions in job payload — what should this bespoke copy do differently?' });
      return;
    }

    const company = await coreDb('companies').where({ slug: companySlug }).first();
    if (!company) {
      await updateStatus(job.id, 'failed', { errorMessage: `No company found with slug "${companySlug}".` });
      return;
    }
    let existingOverrides;
    try { existingOverrides = JSON.parse(company.module_overrides || '{}'); } catch { existingOverrides = {}; }
    if (existingOverrides[baseModuleKey]) {
      await updateStatus(job.id, 'failed', {
        errorMessage: `"${company.name}" already has a bespoke copy of "${baseModuleKey}" (${existingOverrides[baseModuleKey].routeFile}). Ask for revisions on that copy directly instead of forking again.`,
      });
      return;
    }

    const mb = config.aida.moduleBuilder;
    const ca = config.aida.codingAgent;
    if (!mb.enabled) {
      await updateStatus(job.id, 'failed', { errorMessage: 'Module builder is not fully configured yet (needs AIDA_MODULE_BACKEND_REPO/AIDA_MODULE_FRONTEND_REPO and AIDA_STAGING_SQL_* env vars).' });
      return;
    }
    if (!ca.enabled || !ca.githubToken) {
      await updateStatus(job.id, 'failed', { errorMessage: 'Coding agent is not configured (missing provider API key or AIDA_CODING_AGENT_GITHUB_TOKEN).' });
      return;
    }

    const [backendOwner, backendRepoName] = mb.backendRepo.split('/');
    const companySlugSafe = sanitizeSlugPart(companySlug);
    const variantBaseName = `${baseModuleKey}__${companySlugSafe}`;
    const variantRouteFile = `src/routes/variants/${variantBaseName}.js`;
    const variantSchemaPrefix = `module_${variantBaseName}`;
    const branchName = `aida/fork-${variantBaseName}-${job.id}`;

    await appendEvent(job.id, 'started', { baseModuleKey, companySlug, variantRouteFile });

    const useVps = config.aida.vpsBridge.enabled;
    const sandboxOpts = { backend: useVps ? 'vps' : 'local' };
    const useVpsCodingAgent = useVps && config.aida.vpsCodingAgent.enabled;

    let backendSandbox;
    try {
      backendSandbox = await createSandbox(backendOwner, backendRepoName, ca.githubToken, 'main', sandboxOpts);
      await appendEvent(job.id, 'cloned', { backendRepo: mb.backendRepo, backend: sandboxOpts.backend });

      const hasPkg = await fileExists(backendSandbox.dir, 'package.json');
      if (hasPkg) {
        const install = await runCommand(backendSandbox.dir, 'npm', ['install', '--no-audit', '--no-fund'], { timeoutMs: 180_000 });
        if (install.exitCode !== 0) {
          await updateStatus(job.id, 'failed', { errorMessage: `npm install failed: ${install.stderr.slice(0, 500)}` });
          await appendEvent(job.id, 'failed', { stage: 'install' });
          return;
        }
      }
      await appendEvent(job.id, 'installed');

      await createBranch(backendSandbox, branchName);

      // Snapshot BEFORE copying the base file — the copy itself must count
      // as a "new file" from the guardrail's point of view, so the agent is
      // free to edit it.
      const existingFiles = await snapshotExistingFiles(backendSandbox.dir);

      const baseRouteFile = FORKABLE_MODULES[baseModuleKey].routeFile;
      const baseContent = await readFile(backendSandbox.dir, baseRouteFile);
      await writeFile(backendSandbox.dir, variantRouteFile, baseContent);
      await appendEvent(job.id, 'base_module_copied', { from: baseRouteFile, to: variantRouteFile });

      const nextNumber = await nextVariantScriptNumber(backendSandbox.dir);
      const task = buildForkTask({
        baseModuleKey, variantRouteFile, companyName: company.name, instructions, nextNumber, variantSchemaPrefix,
      });

      await appendEvent(job.id, 'agent_started', { engine: useVpsCodingAgent ? 'vps_claude_code_cli' : `local_${ca.provider}` });
      let agentResult;
      if (useVpsCodingAgent) {
        const result = await vpsCodingAgentClient.run(backendSandbox.sandboxId, task + vpsGuardrailReminder());
        agentResult = { success: result.success, summary: result.summary, toolLog: result.toolLog };
      } else {
        const toolLog = [];
        agentResult = await runModuleBuilderAgent({
          sandboxDirs: { backend: backendSandbox.dir, frontend: null },
          task,
          existingFiles: { backend: existingFiles, frontend: new Set() },
          insertOnlyFiles: { backend: [], frontend: [] }, // no exceptions at all for a fork — see this file's header comment
          originalContents: { backend: new Map(), frontend: new Map() },
          maxIterations: 60,
          onEvent: (e) => toolLog.push(e),
        });
      }
      await appendEvent(job.id, 'agent_finished', { success: agentResult.success, toolCallCount: agentResult.toolLog.length });

      if (!agentResult.success) {
        await updateStatus(job.id, 'failed', {
          errorMessage: agentResult.summary,
          result: { baseModuleKey, companySlug, agentSummary: agentResult.summary, toolLog: agentResult.toolLog },
        });
        await appendEvent(job.id, 'failed', { stage: 'agent' });
        return;
      }

      const backendCommit = await commitAll(backendSandbox, `AIDA: bespoke fork of ${baseModuleKey} for ${companySlug}`);
      if (!backendCommit.committed) {
        await updateStatus(job.id, 'completed', {
          result: { baseModuleKey, companySlug, agentSummary: agentResult.summary, changed: false, toolLog: agentResult.toolLog },
        });
        await appendEvent(job.id, 'completed', { changed: false });
        return;
      }

      if (useVpsCodingAgent) {
        try {
          await verifyChangesAllowed({
            sandboxDir: backendSandbox.dir, changedPaths: backendCommit.changedPaths,
            existingFiles, insertOnlyFiles: [], originalContents: new Map(),
          });
          await appendEvent(job.id, 'guardrail_check_passed');
        } catch (e) {
          await updateStatus(job.id, 'failed', {
            errorMessage: `The coding agent violated a safety guardrail, so nothing was pushed: ${e.message}`,
            result: { baseModuleKey, companySlug, agentSummary: agentResult.summary, toolLog: agentResult.toolLog },
          });
          await appendEvent(job.id, 'guardrail_check_failed', { error: e.message });
          return;
        }
      }

      await pushBranch(backendSandbox);
      const backendPr = await openPullRequest({
        owner: backendOwner, repo: backendRepoName, token: ca.githubToken,
        head: branchName, base: 'main',
        title: `AIDA bespoke fork: ${baseModuleKey} for ${companySlug}`,
        body: `${agentResult.summary}\n\n---\n_Bespoke per-company module fork, requested for "${company.name}" (${companySlug}). The shared base "${baseModuleKey}" module is untouched — every other company keeps running it exactly as today. Once merged, this company's ` +
          `module_overrides gets set automatically and its real tenant DB is provisioned with any new schema file this PR adds. Opened automatically by AIDA's module-fork job (${job.id}). Review the diff, CI status, and preview, then Approve or Reject in the AIDA Job panel._`,
      });
      await appendEvent(job.id, 'pr_opened', { prNumber: backendPr.number, prUrl: backendPr.html_url });

      // Detect any new schema file the agent actually created, so resume()
      // knows exactly what to run against the real tenant DB on approval —
      // same "diff the sandbox against the pre-task snapshot" technique
      // createModule.js uses for its own staging-preview seed step.
      let newSchemaFile = null;
      try {
        const variantSqlFiles = (await listFiles(backendSandbox.dir, 'ogtrack-sql-schema/tenant/variants', { recursive: false }))
          .filter((f) => f.endsWith('.sql'));
        newSchemaFile = variantSqlFiles.find((f) => f.includes(variantSchemaPrefix)) || null;
      } catch { /* no variants dir created — this fork added no new schema, which is fine */ }

      const previewUrls = {
        // Same caveat as createModule.js's own preview: this is the ONE
        // shared preview slot pointed at the generic staging DB/company, not
        // this specific company's real tenant data — useful to confirm the
        // route code itself boots and responds correctly, not a true
        // "preview against Cajo's real inventory" (flagged as a known
        // limitation in the plan this was built from).
        backendUrl: config.aida.previewBackendUrl,
        backendReady: !!config.aida.previewBackendUrl,
      };

      await updateStatus(job.id, 'awaiting_approval', {
        result: {
          baseModuleKey, companySlug, companyId: company.id, companyName: company.name,
          agentSummary: agentResult.summary, changed: true, branch: branchName,
          backendRepo: mb.backendRepo,
          backendPr: { number: backendPr.number, url: backendPr.html_url },
          previewUrls,
          variantRouteFile: `variants/${variantBaseName}.js`,
          variantSchemaFile: newSchemaFile ? `variants/${newSchemaFile.split('/').pop()}` : null,
          toolLog: agentResult.toolLog,
          existingFilesList: { backend: [...existingFiles] },
        },
      });
      await appendEvent(job.id, 'awaiting_approval', { prUrl: backendPr.html_url });
      return;
    } catch (e) {
      const safeMessage = ca.githubToken ? e.message.split(ca.githubToken).join('***') : e.message;
      await updateStatus(job.id, 'failed', { errorMessage: safeMessage });
      await appendEvent(job.id, 'failed', { error: safeMessage });
    } finally {
      await backendSandbox?.cleanup().catch((e) => console.error(`[aida] fork_module job ${job.id}: sandbox cleanup failed:`, e.message));
    }
  },

  /** Approve: merges the PR, then writes companies.module_overrides and provisions the new schema file (if any) against this company's REAL tenant DB. */
  async resume(job, { appendEvent, updateStatus }) {
    const { backendRepo, backendPr, companyId, baseModuleKey, variantRouteFile, variantSchemaFile } = job.result || {};
    try {
      const [owner, repoName] = backendRepo.split('/');
      await mergePullRequest({ owner, repo: repoName, token: config.aida.codingAgent.githubToken, pullNumber: backendPr.number });
      await appendEvent(job.id, 'merged', { prNumber: backendPr.number });

      const company = await coreDb('companies').where({ id: companyId }).first();
      if (!company) {
        await updateStatus(job.id, 'failed', { errorMessage: 'Merged, but the target company no longer exists — module_overrides was not written.' });
        return;
      }
      let overrides;
      try { overrides = JSON.parse(company.module_overrides || '{}'); } catch { overrides = {}; }
      overrides[baseModuleKey] = { routeFile: variantRouteFile, schemaFile: variantSchemaFile || null };
      await coreDb('companies').where({ id: companyId }).update({ module_overrides: JSON.stringify(overrides), updated_at: new Date() });
      await appendEvent(job.id, 'module_override_written', { baseModuleKey, override: overrides[baseModuleKey] });

      if (variantSchemaFile) {
        const enabledModules = JSON.parse(company.enabled_modules || '[]');
        const freshCompany = { ...company, module_overrides: JSON.stringify(overrides) };
        try {
          await provisionModulesForExistingCompany(freshCompany, enabledModules);
          await appendEvent(job.id, 'variant_schema_provisioned', { schemaFile: variantSchemaFile });
        } catch (e) {
          // The merge and the override write already succeeded — a schema
          // provisioning failure here needs a human to re-run provisioning
          // manually, not a silent "completed" status that hides it.
          await updateStatus(job.id, 'failed', {
            errorMessage: `Merged and module_overrides written, but provisioning the new schema file failed: ${e.message}. Re-run provisioning for this company manually.`,
            result: { ...job.result, merged: true, overrideWritten: true },
          });
          await appendEvent(job.id, 'variant_schema_provision_failed', { error: e.message });
          return;
        }
      }

      await updateStatus(job.id, 'completed', { result: { ...job.result, merged: true, overrideWritten: true } });
    } catch (e) {
      await updateStatus(job.id, 'failed', { errorMessage: `Approved, but merging/finishing failed: ${e.message}` });
      await appendEvent(job.id, 'merge_failed', { error: e.message });
    }
  },

  /** Reject: closes the PR. Nothing in the database was ever touched before this point, so there's nothing else to undo. */
  async onReject(job, { appendEvent }) {
    const { backendRepo, backendPr } = job.result || {};
    try {
      const [owner, repoName] = backendRepo.split('/');
      await closePullRequest({ owner, repo: repoName, token: config.aida.codingAgent.githubToken, pullNumber: backendPr.number });
      await appendEvent(job.id, 'pr_closed', { prNumber: backendPr.number });
    } catch (e) {
      await appendEvent(job.id, 'pr_close_failed', { error: e.message });
    }
  },
};
