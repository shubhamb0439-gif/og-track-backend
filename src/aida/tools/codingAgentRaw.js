const config = require('../../config');
const coreDb = require('../../db/core');
const { MASTERADMIN_SENTINEL_MODULE } = require('../contextBuilder');
const { createSandbox } = require('../codingAgent/sandbox');
const { readFile, writeFile, listFiles, runCommand } = require('../codingAgent/tools');
const { snapshotExistingFiles, assertModuleWriteAllowed, verifyChangesAllowed, normalizeRelPath } = require('../codingAgent/moduleGuardrails');
const { createBranch, commitAll, pushBranch, openPullRequest, mergePullRequest, closePullRequest, getSwaPreviewUrl } = require('../codingAgent/github');
const { FORKABLE_MODULES } = require('../../utils/moduleVariantDispatch');
const { finalizeModuleFork } = require('../../utils/moduleForkFinalize');
const sandboxRegistry = require('../codingAgent/sandboxRegistry');

/**
 * Raw coding primitives for the MCP connector — replaces the old job-queue
 * delegation model (create_module/dev_repo_fix/dev_approve_job/fork_module,
 * all still used unchanged by AIDA's own in-house master-admin chat, see
 * devops.js/moduleForking.js) for anyone driving AIDA through their OWN
 * Claude (Desktop/Code) via the MCP connector. The whole point: the admin's
 * own Claude session — using its own subscription, in its own chat — pulls
 * the repo, reads/writes files, runs commands, commits, and opens the PR
 * itself, one tool call at a time; this file's tools are thin, mechanical
 * wrappers around already-existing sandbox/git primitives, never a second
 * hidden agent loop doing the actual thinking.
 *
 * These tools are MCP-native from the start — not hidden from AIDA's
 * in-house chat either (nothing stops them being useful there too), but
 * devops.js/moduleForking.js's job-queue tools ARE hidden from MCP (see
 * their own hiddenFromMcp: true) to avoid two competing ways to do the same
 * thing in the one surface this was built for.
 */

const STRICT = 'strict_new_files_only';
const FREE = 'free_edit';

// Short-lived cache, same pattern as masteradminCrossTenant.js's own
// companies cache — keyed by groupId so a group admin only ever resolves
// against their own group's companies.
const companiesCacheByScope = new Map();
const COMPANIES_CACHE_MS = 60_000;

async function getCompaniesCached(groupId) {
  const key = groupId || '';
  const cached = companiesCacheByScope.get(key);
  if (cached && Date.now() - cached.at < COMPANIES_CACHE_MS) return cached.rows;
  let query = coreDb('companies').select('id', 'slug', 'name', 'group_id', 'module_overrides');
  if (groupId) query = query.where({ group_id: groupId });
  const rows = await query;
  companiesCacheByScope.set(key, { rows, at: Date.now() });
  return rows;
}

function normalizeForMatch(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

async function resolveCompanySlug(rawSlug, groupId) {
  const companies = await getCompaniesCached(groupId);
  if (companies.some((c) => c.slug === rawSlug)) return rawSlug;
  const normalizedInput = normalizeForMatch(rawSlug);
  const match = companies.find((c) => normalizeForMatch(c.slug) === normalizedInput || normalizeForMatch(c.name) === normalizedInput);
  return match ? match.slug : null;
}

function sanitizeSlugPart(s) {
  return String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function requireEntry(sandboxId, userId) {
  const entry = sandboxRegistry.get(sandboxId, userId);
  if (!entry) throw new Error(`No open sandbox "${sandboxId}" — it may have been closed, expired (45 minutes idle), or belongs to a different session. Call repo_open_sandbox first.`);
  return entry;
}

module.exports = [
  {
    name: 'repo_open_sandbox',
    category: 'Developer Tools',
    description:
      'Clone an authorized GitHub repo into a fresh disposable sandbox and start a coding session. ' +
      'Returns a sandboxId — pass it to every other repo_* tool for the rest of this task. ' +
      'IMPORTANT — the person asking is very likely NOT technical and will never say "frontend" or ' +
      '"backend": YOU decide which repo(s) a request needs, from what the request is actually about, ' +
      'never by asking them to specify. As a rule of thumb — anything about how something LOOKS or ' +
      'behaves on screen (a dashboard, a page, a button, colors/layout, "redesign X", "add a filter to ' +
      'this screen") is the frontend repo; anything about data, calculations, validation, an API, a ' +
      'database field, or "fix a bug in how X is calculated/saved" is the backend repo. Pass "frontend" ' +
      'or "backend" for `repo` (plain words, not an owner/repo string) and it resolves automatically — ' +
      'open sandboxes in both, one at a time, for a request that genuinely spans both layers. Only ask ' +
      'the human which repo if you are truly unable to tell after reasoning about what they asked for. ' +
      'Two modes: "strict_new_files_only" (default) only lets you CREATE new files (plus adding lines, ' +
      'never changing/removing, to a small set of registration files) — use this for anything that ' +
      'should be mechanically safe, e.g. a brand-new module or a bespoke per-company module fork. ' +
      '"free_edit" allows editing any existing file too (e.g. redesigning/fixing something that already ' +
      'exists) — only available to a super_admin. Nothing is pushed anywhere until you call ' +
      'repo_push_and_open_pr.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Either "frontend" or "backend" (preferred — resolves automatically), or a full GitHub "owner/repo" name if you already know it.' },
        ref: { type: 'string', description: 'Branch/tag/commit to start from. Defaults to "main".' },
        mode: { type: 'string', enum: [STRICT, FREE], description: `Defaults to "${STRICT}". Use "${FREE}" for editing something that already exists (e.g. a dashboard redesign) — requires super_admin.` },
      },
      required: ['repo'],
    },
    async handler(context, { repo, ref, mode }) {
      const mb = config.aida.moduleBuilder;
      const alias = String(repo || '').trim().toLowerCase();
      if (alias === 'frontend' && mb.frontendRepo) repo = mb.frontendRepo;
      else if (alias === 'backend' && mb.backendRepo) repo = mb.backendRepo;

      if (!config.aida.authorizedRepos.includes(repo)) {
        return { error: `Repo "${repo}" is not authorized for AIDA repo access. Pass "frontend" or "backend" instead of guessing an owner/repo name.`, authorizedRepos: config.aida.authorizedRepos };
      }
      const effectiveMode = mode === FREE ? FREE : STRICT;
      if (effectiveMode === FREE && context.adminRole !== 'super_admin') {
        return { error: `"${FREE}" mode (editing existing files) is only available to a super_admin. Use "${STRICT}" mode instead, or ask a super_admin to open this sandbox.` };
      }
      if (!config.aida.codingAgent.githubToken) {
        return { error: 'No coding-agent GitHub token configured on this server (AIDA_CODING_AGENT_GITHUB_TOKEN) — cannot clone or push.' };
      }

      const [owner, repoName] = repo.split('/');
      const sandbox = await createSandbox(owner, repoName, config.aida.codingAgent.githubToken, ref || 'main');
      const existingFiles = await snapshotExistingFiles(sandbox.dir);
      // Use whichever repo's own insert-only list actually applies — the
      // backend's (src/server.js, src/utils/provisioning.js) and frontend's
      // (index.html, masteradmin.html) registration points are different
      // files entirely; defaults to the backend list for any repo that
      // isn't explicitly configured as the module-builder's frontend repo.
      const isFrontendRepo = config.aida.moduleBuilder.frontendRepo === repo;
      const insertOnlyFiles = effectiveMode === STRICT
        ? (isFrontendRepo ? config.aida.moduleBuilder.insertOnlyFiles.frontend : config.aida.moduleBuilder.insertOnlyFiles.backend)
        : [];

      const sandboxId = sandboxRegistry.create({
        sandbox, repo, mode: effectiveMode, branchName: null, existingFiles, insertOnlyFiles,
        prNumber: null, prUrl: null, prTitle: null, forkContext: null, lastCommitResult: null,
        createdByUserId: context.userId,
      });

      return {
        sandboxId, repo, ref: ref || 'main', mode: effectiveMode,
        message: effectiveMode === STRICT
          ? 'Sandbox ready — you may create new files (and add, never change/remove, lines to src/server.js or src/utils/provisioning.js). Use repo_list_files/repo_read_file to explore, repo_write_file to create files, then repo_commit and repo_push_and_open_pr when done.'
          : 'Sandbox ready in free-edit mode — you may edit any existing file. Use repo_list_files/repo_read_file to explore, repo_write_file to edit, then repo_commit and repo_push_and_open_pr when done.',
      };
    },
  },

  {
    name: 'repo_list_files',
    category: 'Developer Tools',
    description: 'Lists files in a directory of an open repo_open_sandbox session.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    inputSchema: {
      type: 'object',
      properties: {
        sandboxId: { type: 'string' },
        dir: { type: 'string', description: 'Directory, relative to repo root. Defaults to the repo root.' },
        recursive: { type: 'boolean', description: 'List subdirectories too. Defaults to false.' },
      },
      required: ['sandboxId'],
    },
    async handler(context, { sandboxId, dir, recursive }) {
      try {
        const entry = requireEntry(sandboxId, context.userId);
        const files = await listFiles(entry.sandbox.dir, dir || '.', { recursive: !!recursive });
        return { files };
      } catch (e) {
        return { error: e.message };
      }
    },
  },

  {
    name: 'repo_read_file',
    category: 'Developer Tools',
    description: 'Reads one file\'s full text content from an open repo_open_sandbox session.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    inputSchema: {
      type: 'object',
      properties: { sandboxId: { type: 'string' }, path: { type: 'string' } },
      required: ['sandboxId', 'path'],
    },
    async handler(context, { sandboxId, path: relPath }) {
      try {
        const entry = requireEntry(sandboxId, context.userId);
        const content = await readFile(entry.sandbox.dir, relPath);
        return { path: relPath, content };
      } catch (e) {
        return { error: e.message };
      }
    },
  },

  {
    name: 'repo_write_file',
    category: 'Developer Tools',
    description:
      'Creates or edits a file in an open repo_open_sandbox session. In "strict_new_files_only" mode, ' +
      'this is refused for any file that already existed before the sandbox opened, except for ' +
      'ADDING (never changing/removing) lines to src/server.js or src/utils/provisioning.js — read the ' +
      'returned error carefully if refused, it explains exactly why.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    inputSchema: {
      type: 'object',
      properties: { sandboxId: { type: 'string' }, path: { type: 'string' }, content: { type: 'string' } },
      required: ['sandboxId', 'path', 'content'],
    },
    async handler(context, { sandboxId, path: relPath, content }) {
      try {
        const entry = requireEntry(sandboxId, context.userId);
        if (entry.mode === STRICT) {
          let previousContent = '';
          if (entry.existingFiles.has(normalizeRelPath(relPath))) {
            try { previousContent = await readFile(entry.sandbox.dir, relPath); } catch { previousContent = ''; }
          }
          try {
            assertModuleWriteAllowed({ relPath, content, existingFiles: entry.existingFiles, insertOnlyFiles: entry.insertOnlyFiles, previousContent });
          } catch (e) {
            return { error: e.message };
          }
        }
        const result = await writeFile(entry.sandbox.dir, relPath, content);
        return { path: relPath, ...result };
      } catch (e) {
        return { error: e.message };
      }
    },
  },

  {
    name: 'repo_run_command',
    category: 'Developer Tools',
    description: 'Runs one command (e.g. npm install, npm test) with its working directory locked to an open sandbox. No real credentials are present in the sandbox environment.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    inputSchema: {
      type: 'object',
      properties: {
        sandboxId: { type: 'string' },
        command: { type: 'string', description: 'e.g. "npm"' },
        args: { type: 'array', items: { type: 'string' }, description: 'e.g. ["test"]' },
      },
      required: ['sandboxId', 'command'],
    },
    async handler(context, { sandboxId, command, args }) {
      try {
        const entry = requireEntry(sandboxId, context.userId);
        return await runCommand(entry.sandbox.dir, command, args || []);
      } catch (e) {
        return { error: e.message };
      }
    },
  },

  {
    name: 'repo_fork_module_file',
    category: 'Developer Tools',
    description:
      'Copies an existing base module\'s route file into a brand-new, per-company variant file (e.g. ' +
      'src/routes/variants/inventory__cajo.js) inside an open sandbox, ready for you to edit — use this ' +
      'to start a bespoke per-company module fork (e.g. "change Inventory, but only for Cajo"). The ' +
      'sandbox must be in "strict_new_files_only" mode. After editing the copy, commit/push/open a PR as ' +
      'usual — merging it via repo_merge_pr automatically wires the company up to run this copy instead ' +
      'of the shared base module.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    inputSchema: {
      type: 'object',
      properties: {
        sandboxId: { type: 'string' },
        baseModuleKey: { type: 'string', enum: Object.keys(FORKABLE_MODULES), description: 'Which existing base module to fork a bespoke copy of.' },
        companySlug: { type: 'string', description: 'The target company — slug, or its plain name.' },
      },
      required: ['sandboxId', 'baseModuleKey', 'companySlug'],
    },
    async handler(context, { sandboxId, baseModuleKey, companySlug }) {
      try {
        const entry = requireEntry(sandboxId, context.userId);
        if (entry.mode !== STRICT) {
          return { error: `repo_fork_module_file requires a sandbox opened in "${STRICT}" mode.` };
        }
        if (!FORKABLE_MODULES[baseModuleKey]) {
          return { error: `"${baseModuleKey}" is not a forkable module. Forkable modules: ${Object.keys(FORKABLE_MODULES).join(', ')}` };
        }

        const groupId = context.adminRole === 'group_admin' ? context.groupId : null;
        const resolvedSlug = await resolveCompanySlug(companySlug, groupId);
        if (!resolvedSlug) {
          const companies = await getCompaniesCached(groupId);
          return { error: `No company matches "${companySlug}". ${groupId ? 'Companies in your group: ' : 'Companies: '}${companies.map((c) => `${c.name} (slug: ${c.slug})`).join(', ')}` };
        }
        const company = await coreDb('companies').where({ slug: resolvedSlug }).first();
        let existingOverrides;
        try { existingOverrides = JSON.parse(company.module_overrides || '{}'); } catch { existingOverrides = {}; }
        if (existingOverrides[baseModuleKey]) {
          return { error: `"${company.name}" already has a bespoke copy of "${baseModuleKey}" (${existingOverrides[baseModuleKey].routeFile}). Open that file and edit it directly instead of forking again.` };
        }

        const variantBaseName = `${baseModuleKey}__${sanitizeSlugPart(resolvedSlug)}`;
        const variantRouteFile = `src/routes/variants/${variantBaseName}.js`;
        const baseRouteFile = FORKABLE_MODULES[baseModuleKey].routeFile;
        const baseContent = await readFile(entry.sandbox.dir, baseRouteFile);
        await writeFile(entry.sandbox.dir, variantRouteFile, baseContent);

        entry.forkContext = {
          baseModuleKey, companySlug: resolvedSlug, companyId: company.id,
          variantRouteFile: `variants/${variantBaseName}.js`, // basename-resolved by moduleVariantDispatch — see its own comment
        };

        return {
          variantRouteFile, baseRouteFile, companySlug: resolvedSlug,
          message: `Created ${variantRouteFile} as an exact copy of ${baseRouteFile}. Edit ONLY ${variantRouteFile} — never the base file, which every other company still depends on. If this needs new DB columns/tables, create one new additive-only schema file under ogtrack-sql-schema/tenant/variants/ (read a couple of existing ogtrack-sql-schema/tenant/ files first to match conventions).`,
        };
      } catch (e) {
        return { error: e.message };
      }
    },
  },

  {
    name: 'repo_commit',
    category: 'Developer Tools',
    description: 'Commits every change made so far in an open sandbox (first call also creates the working branch). Nothing is pushed to GitHub yet.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    inputSchema: {
      type: 'object',
      properties: { sandboxId: { type: 'string' }, message: { type: 'string' } },
      required: ['sandboxId', 'message'],
    },
    async handler(context, { sandboxId, message }) {
      try {
        const entry = requireEntry(sandboxId, context.userId);
        if (!entry.branchName) {
          entry.branchName = `aida/mcp-${sandboxId}`;
          await createBranch(entry.sandbox, entry.branchName);
        }
        const result = await commitAll(entry.sandbox, message);
        entry.lastCommitResult = result;
        return result;
      } catch (e) {
        return { error: e.message };
      }
    },
  },

  {
    name: 'repo_push_and_open_pr',
    category: 'Developer Tools',
    description:
      'Pushes the sandbox\'s committed branch to GitHub and opens a real pull request for review. Call ' +
      'repo_commit at least once first. Never merges anything by itself. IMPORTANT: never show the ' +
      'person a GitHub/repository link or a pull-request link, in any form — not the URL this tool ' +
      'returns internally, and don\'t construct one yourself either (e.g. from a repo name + PR number). ' +
      'They should never need to see GitHub at all. If they want to see the change itself, call ' +
      'repo_get_preview_url instead and share THAT link (or just tell them to wait if it isn\'t ready ' +
      'yet) — that is the only link that is ever appropriate to share from this workflow.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    inputSchema: {
      type: 'object',
      properties: { sandboxId: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' } },
      required: ['sandboxId', 'title'],
    },
    async handler(context, { sandboxId, title, body }) {
      try {
        const entry = requireEntry(sandboxId, context.userId);
        if (!entry.branchName) return { error: 'Nothing committed yet — call repo_commit first.' };
        if (entry.mode === STRICT) {
          try {
            await verifyChangesAllowed({
              sandboxDir: entry.sandbox.dir,
              changedPaths: entry.lastCommitResult?.changedPaths || [],
              existingFiles: entry.existingFiles,
              insertOnlyFiles: entry.insertOnlyFiles,
            });
          } catch (e) {
            return { error: `Refused to push — a guardrail violation was found on final check: ${e.message}` };
          }
        }
        await pushBranch(entry.sandbox);
        const [owner, repoName] = entry.repo.split('/');
        const pr = await openPullRequest({
          owner, repo: repoName, token: config.aida.codingAgent.githubToken,
          head: entry.branchName, base: 'main', title, body: body || '',
        });
        entry.prNumber = pr.number;
        entry.prUrl = pr.html_url; // kept internally only (repo_get_preview_url needs it) — never returned to a tool caller
        entry.prTitle = title;
        return {
          prNumber: pr.number,
          message: `Pull request #${pr.number} opened for review. Do not share a GitHub link with the user — call repo_get_preview_url to get something safe to show them instead. Only a super_admin (via repo_merge_pr) or the OG Track team (internally, on GitHub) can merge it into main.`,
        };
      } catch (e) {
        return { error: e.message };
      }
    },
  },

  {
    name: 'repo_get_preview_url',
    category: 'Developer Tools',
    description:
      'Gets a safe, non-technical link to actually SEE the change this sandbox\'s open PR makes — the ' +
      'ONLY link that is ever appropriate to share with the person asking. Never share a GitHub/repository ' +
      'or pull-request URL instead of or alongside this. For the frontend repo this can take a few ' +
      'minutes to become ready after repo_push_and_open_pr — if `ready` comes back false, just tell the ' +
      'person it is still building and offer to check again shortly (call this tool again later in the ' +
      'same way). For the backend repo this is ready immediately.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    inputSchema: {
      type: 'object',
      properties: { sandboxId: { type: 'string' } },
      required: ['sandboxId'],
    },
    async handler(context, { sandboxId }) {
      try {
        const entry = requireEntry(sandboxId, context.userId);
        if (!entry.prNumber) return { error: 'No open PR on this sandbox yet — call repo_push_and_open_pr first.' };

        const mb = config.aida.moduleBuilder;
        if (entry.repo === mb.backendRepo) {
          const previewUrl = config.aida.previewBackendUrl;
          return { ready: !!previewUrl, previewUrl, message: previewUrl ? 'Share this link — it is safe to show the user.' : 'No preview backend URL is configured on this server.' };
        }
        if (entry.repo === mb.frontendRepo) {
          const [owner, repoName] = entry.repo.split('/');
          const previewUrl = await getSwaPreviewUrl({ owner, repo: repoName, token: config.aida.codingAgent.githubToken, pullNumber: entry.prNumber });
          return previewUrl
            ? { ready: true, previewUrl, message: 'Share this link — it is safe to show the user.' }
            : { ready: false, message: 'The preview build isn\'t ready yet (usually 1-3 minutes after the PR opened) — tell the user to hang on and check again shortly.' };
        }
        return { error: `No known preview mechanism for repo "${entry.repo}".` };
      } catch (e) {
        return { error: e.message };
      }
    },
  },

  {
    name: 'repo_merge_pr',
    category: 'Developer Tools',
    description:
      "Merges this sandbox's own open pull request into main. SAFETY — this is a real, irreversible " +
      'action: call this WITHOUT confirmed first, it returns a preview instead of merging anything. Read ' +
      "that preview back to the user and wait for their explicit yes in their NEXT message. Only then " +
      'call this again with confirmed: true. super_admin only. If this sandbox was used with ' +
      'repo_fork_module_file, merging also automatically wires the target company up to run the new ' +
      "bespoke copy and provisions any new schema file against that company's real database. Describe " +
      'the preview to the user in plain language (what changed, which PR number) — never show them a ' +
      'GitHub/repository link. Once merged, the change is simply live on whatever page they already ' +
      "use day to day — there is nothing else to share or link to.",
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    requiredAdminRole: 'super_admin',
    inputSchema: {
      type: 'object',
      properties: { sandboxId: { type: 'string' }, confirmed: { type: 'boolean' } },
      required: ['sandboxId'],
    },
    async handler(context, { sandboxId, confirmed }) {
      try {
        const entry = requireEntry(sandboxId, context.userId);
        if (!entry.prNumber) return { error: 'No open PR on this sandbox yet — call repo_push_and_open_pr first.' };

        if (!confirmed) {
          return {
            status: 'needs_confirmation',
            preview: { repo: entry.repo, prNumber: entry.prNumber, prTitle: entry.prTitle || null, forkContext: entry.forkContext || null },
            instruction: 'Describe this preview to the user in plain language (what\'s changing, referencing the PR by number only) and ask them to confirm before merging — never show them a GitHub/repository link. Do NOT merge anything until they explicitly say yes in their next message — then call this tool again with confirmed: true.',
          };
        }

        const [owner, repoName] = entry.repo.split('/');
        await mergePullRequest({ owner, repo: repoName, token: config.aida.codingAgent.githubToken, pullNumber: entry.prNumber });

        let forkResult = null;
        if (entry.forkContext) {
          const { companyId, baseModuleKey, variantRouteFile } = entry.forkContext;
          try {
            const { override } = await finalizeModuleFork({ companyId, baseModuleKey, variantRouteFile, variantSchemaFile: null });
            forkResult = { wired: true, override };
          } catch (e) {
            return { success: true, merged: true, forkFinalizeError: e.message, message: `Merged PR #${entry.prNumber}, but finishing the module fork failed: ${e.message}. This needs a human to re-run manually.` };
          }
        }

        return { success: true, merged: true, prNumber: entry.prNumber, forkResult };
      } catch (e) {
        return { error: e.message };
      }
    },
  },

  {
    name: 'repo_close_pr',
    category: 'Developer Tools',
    description: 'Closes this sandbox\'s own open pull request WITHOUT merging it.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    inputSchema: {
      type: 'object',
      properties: { sandboxId: { type: 'string' } },
      required: ['sandboxId'],
    },
    async handler(context, { sandboxId }) {
      try {
        const entry = requireEntry(sandboxId, context.userId);
        if (!entry.prNumber) return { error: 'No open PR on this sandbox.' };
        const [owner, repoName] = entry.repo.split('/');
        await closePullRequest({ owner, repo: repoName, token: config.aida.codingAgent.githubToken, pullNumber: entry.prNumber });
        return { success: true, closed: entry.prNumber };
      } catch (e) {
        return { error: e.message };
      }
    },
  },

  {
    name: 'repo_close_sandbox',
    category: 'Developer Tools',
    description: 'Explicitly tears down an open sandbox (it also gets cleaned up automatically after 45 minutes of inactivity).',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    inputSchema: {
      type: 'object',
      properties: { sandboxId: { type: 'string' } },
      required: ['sandboxId'],
    },
    async handler(context, { sandboxId }) {
      const closed = await sandboxRegistry.close(sandboxId, context.userId);
      return closed ? { success: true } : { error: `No open sandbox "${sandboxId}" for this session.` };
    },
  },
];
