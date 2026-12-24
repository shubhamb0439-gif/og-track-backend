const config = require('../../config');
const jobStore = require('../jobs/jobStore');
const jobRunner = require('../jobs/jobRunner');
const { MASTERADMIN_SENTINEL_MODULE } = require('../contextBuilder');
const { tryResolvePreviewUrl } = require('../jobs/previewResolver');

/** Human-readable summary of what approving/rejecting a job would actually do — shown to the user before either tool acts for real. */
function describeJob(job) {
  if (job.kind === 'create_module') {
    const prs = [
      job.result?.backendPr && `backend PR #${job.result.backendPr.number} (${job.result.backendPr.url})`,
      job.result?.frontendPr && `frontend PR #${job.result.frontendPr.number} (${job.result.frontendPr.url})`,
    ].filter(Boolean);
    return { jobId: job.id, kind: job.kind, moduleName: job.result?.moduleName, prs };
  }
  return { jobId: job.id, kind: job.kind, repo: job.result?.repo, task: job.result?.task, pr: job.result?.prNumber && `PR #${job.result.prNumber} (${job.result.prUrl})` };
}

/**
 * Master-admin-only "AIDA as a coding agent" tools — the lightweight,
 * no-code-execution first slice of the AIDA power-tier plan's Part 1. See
 * src/aida/jobs/jobKinds/devDiagnose.js for what actually runs.
 */
module.exports = [
  {
    name: 'dev_repo_diagnose',
    description:
      'Clone an authorized GitHub repository and produce a diagnosis report (bugs, security ' +
      'vulnerabilities, performance issues, code quality, configuration issues, architectural ' +
      'concerns, dependency risks). Read-only: clones and reads source text only, never executes ' +
      "anything from the repo. Runs as a background job — returns a job id immediately; call " +
      'dev_get_job_status with that id later to get the actual report.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    requiredAdminRole: 'super_admin',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: "GitHub 'owner/repo' full name, e.g. 'my-org/my-repo'." },
      },
      required: ['repo'],
    },
    async handler(context, { repo }) {
      if (!config.aida.authorizedRepos.includes(repo)) {
        return {
          error: `Repo "${repo}" is not authorized for AIDA repo access.`,
          authorizedRepos: config.aida.authorizedRepos,
        };
      }
      const job = await jobStore.createJob({ kind: 'dev_diagnose', createdByUserId: context.userId, payload: { repo } });
      return {
        jobId: job.id,
        status: job.status,
        message: `Started diagnosing ${repo} (job ${job.id}). This runs in the background — ask me to check on it in a bit.`,
      };
    },
  },

  {
    name: 'generate_document',
    category: 'Documents',
    description:
      'Generates a real PowerPoint (pptx), Excel (xlsx), Word (docx), or PDF file using Anthropic\'s own ' +
      'pre-built Agent Skills — ALWAYS talks to Anthropic directly for this regardless of which provider the ' +
      'rest of the conversation is using. Runs as a background job — returns a job id immediately, NOT the ' +
      'file itself; a real one can take over two minutes. Call dev_get_job_status with that id later to get ' +
      'the result (narrationText, and fileUrl if a file was produced — not every request produces a ' +
      'retrievable file, in which case only narrationText is present).',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    inputSchema: {
      type: 'object',
      properties: {
        skillId: { type: 'string', enum: ['pptx', 'xlsx', 'docx', 'pdf'], description: 'Which kind of document to generate.' },
        instructions: { type: 'string', description: 'A full, specific description of the document to create — exactly as you\'d phrase the request to Claude directly, e.g. "Create a presentation about renewable energy with 5 slides."' },
      },
      required: ['skillId', 'instructions'],
    },
    async handler(context, { skillId, instructions }) {
      if (!config.aida.anthropicApiKey && !config.aida.apiKey) {
        return { error: 'Document generation needs an Anthropic API key configured on this server (ANTHROPIC_API_KEY) — it always uses Anthropic directly for this, independent of the conversation\'s own provider.' };
      }
      const job = await jobStore.createJob({ kind: 'generate_document', createdByUserId: context.userId, payload: { skillId, instructions } });
      return {
        jobId: job.id,
        status: job.status,
        message: `Started generating that ${skillId} (job ${job.id}). This can take a couple of minutes — ask me to check on it in a bit.`,
      };
    },
  },

  {
    name: 'dev_repo_fix',
    description:
      'Ask AIDA to actually diagnose AND FIX a real problem in an authorized repo — clones it into ' +
      'a disposable sandbox, runs a coding agent (reads/writes files, runs the test suite), and if ' +
      'it produces a real fix, pushes a branch and opens a real GitHub pull request for human review ' +
      '(never merges automatically). Runs as a background job — returns a job id immediately; call ' +
      'dev_get_job_status with that id to check progress, or check the AIDA Job panel once it reaches ' +
      "awaiting_approval. Unlike dev_repo_diagnose, this can execute code (npm install/test) — but " +
      'only inside the disposable sandbox, which never has real credentials.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    requiredAdminRole: 'super_admin',
    // The MCP connector uses the raw repo_* tools (codingAgentRaw.js,
    // "free_edit" mode) instead — the admin's own Claude reads/edits/tests
    // the repo directly rather than delegating to this job queue.
    hiddenFromMcp: true,
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: "GitHub 'owner/repo' full name, e.g. 'my-org/my-repo'." },
        task: {
          type: 'string',
          description: 'What to fix, in plain language (e.g. "the attendance clock-out endpoint returns the wrong total hours for a shift that crosses midnight"). If omitted, defaults to: run the test suite and fix whatever is failing.',
        },
      },
      required: ['repo'],
    },
    async handler(context, { repo, task }) {
      if (!config.aida.authorizedRepos.includes(repo)) {
        return {
          error: `Repo "${repo}" is not authorized for AIDA repo access.`,
          authorizedRepos: config.aida.authorizedRepos,
        };
      }
      if (!config.aida.codingAgent.enabled) {
        return { error: 'The coding agent is not configured on this server yet (missing its provider API key).' };
      }
      const job = await jobStore.createJob({ kind: 'dev_repo_fix', createdByUserId: context.userId, payload: { repo, task } });
      return {
        jobId: job.id,
        status: job.status,
        message: `Started working on "${repo}"${task ? ` — ${task}` : ' (running the test suite and fixing anything failing)'} (job ${job.id}). This runs in the background — ask me to check on it in a bit, or watch the AIDA Job panel.`,
      };
    },
  },

  {
    name: 'create_module',
    description:
      'Ask AIDA to build brand-new frontend/backend code from scratch and open a real PR for review — this ' +
      'covers TWO different kinds of requests, set via `kind`: (1) "module" — a new integrated OG Track ' +
      'feature with its own backend routes/database table, e.g. "create me a module called Attendance with ' +
      'these features: ...". (2) "page" — a standalone, self-contained HTML page with NO backend/database ' +
      'involved, e.g. "build me a landing page for a coffee shop" or "make me a Coming Soon page". Always use ' +
      'this tool (not dev_repo_fix) for either kind of "build me something new" request. If the human gives you ' +
      'an actual URL and asks for a "1:1 replica" or a "redesigned/better version" of a real existing website, ' +
      'ALWAYS pass that URL in `sourceUrl` — do not paraphrase or summarize the site into `features` yourself ' +
      'from memory/guessing; the coding agent will actually crawl the real URL (via inspect_website) and use ' +
      'what it finds, including downloading the site\'s real images, which is the only way a "replica" claim is ' +
      'actually true. Clones the repo(s) into disposable sandboxes, writes the code, and if successful, pushes ' +
      'a branch and opens a PR (both repos\' PRs for a module, frontend-only for a page). A real preview link ' +
      'becomes available once GitHub/Azure finish building it (immediate for a module\'s backend half, up to a ' +
      'few minutes for a page/frontend half) — check the AIDA Job panel once the job reaches awaiting_approval. ' +
      'Never merges or goes to production automatically. Runs as a background job — returns a job id ' +
      'immediately; ask me to check on it later.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    requiredAdminRole: 'super_admin',
    // The MCP connector uses the raw repo_* tools (codingAgentRaw.js)
    // instead — the admin's own Claude writes the new module's code
    // directly rather than delegating to this job queue.
    hiddenFromMcp: true,
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['module', 'page'],
          description: '"module" for a new integrated feature with its own backend/database; "page" for a standalone page with no backend involved (a landing page, a "coming soon" page, etc). Defaults to "module" if omitted.',
        },
        moduleName: { type: 'string', description: 'Human-readable name, e.g. "Attendance" or "Coming Soon".' },
        features: {
          type: 'array',
          items: { type: 'string' },
          description: 'For a module: the feature list, one item per feature (e.g. ["Clock in/out with GPS", "Weekly timesheet export"]). For a page: what it should contain/say, one item per section or requirement (e.g. ["Title and short description", "Email signup form"]). If `sourceUrl` is set, this can just be brief extra notes/constraints (e.g. ["No checkout logic, just a showcase"]) since the agent will get the real content from the site itself — it does not need to be re-described here.',
        },
        sourceUrl: {
          type: 'string',
          description: 'Only when the human wants a replica/redesign of a REAL existing website — the exact URL to crawl and base the build on. Omit entirely for anything built from a plain description with no real site to reference.',
        },
      },
      required: ['moduleName', 'features'],
    },
    async handler(context, { moduleName, features, kind, sourceUrl }) {
      if (!config.aida.moduleBuilder.enabled) {
        return { error: 'The module builder is not fully configured on this server yet (missing repo names or the staging database connection).' };
      }
      if (!config.aida.codingAgent.enabled) {
        return { error: 'The coding agent is not configured on this server yet (missing its provider API key).' };
      }
      const effectiveKind = kind === 'page' ? 'page' : 'module';
      const job = await jobStore.createJob({ kind: 'create_module', createdByUserId: context.userId, payload: { moduleName, features, kind: effectiveKind, sourceUrl: sourceUrl || null } });
      return {
        jobId: job.id,
        status: job.status,
        message: `Started building the "${moduleName}" ${effectiveKind} (job ${job.id}). This runs in the background and can take a while — ask me to check on it later.`,
      };
    },
  },

  {
    name: 'dev_get_job_status',
    description:
      'Check the status of a background AIDA job by its job id (e.g. one returned by ' +
      'dev_repo_diagnose). If completed, includes the actual result/report.',
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string' } },
      required: ['jobId'],
    },
    async handler(context, { jobId }) {
      let job = await jobStore.getJob(jobId);
      if (!job) return { error: `No job found with id "${jobId}".` };
      // Same live check the web job panel does — so asking AIDA directly in
      // chat surfaces a just-finished frontend preview link too, not only
      // when the panel happened to already be open.
      job = await tryResolvePreviewUrl(job);
      return { job };
    },
  },

  {
    name: 'dev_revise_job',
    description:
      "Asks AIDA to make ADDITIONAL changes to an 'awaiting_approval' job's existing, still-open pull " +
      "request(s) — pushes more commits to the SAME branch/PR instead of opening a new one or starting a " +
      "separate job. Use this whenever the human wants something tweaked, added, or changed about a build " +
      "that's already sitting in the AIDA Job panel awaiting approval (e.g. 'change the button color', " +
      "'also add a filter for X') — NOT create_module/dev_repo_fix again, which would start an unrelated " +
      "second job/PR with no knowledge of the first. The job stays at awaiting_approval afterward either " +
      "way — still needs dev_approve_job/dev_reject_job exactly as before; nothing merges automatically.",
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    requiredAdminRole: 'super_admin',
    hiddenFromMcp: true,
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        instructions: { type: 'string', description: 'What to change/add/fix, in plain language (e.g. "make the submit button green instead of blue").' },
      },
      required: ['jobId', 'instructions'],
    },
    async handler(context, { jobId, instructions }) {
      const job = await jobStore.getJob(jobId);
      if (!job) return { error: `No job found with id "${jobId}".` };
      if (job.status !== 'awaiting_approval') return { error: `Job ${jobId} is not awaiting approval (status: ${job.status}) — nothing open to revise.` };
      if (!instructions || !instructions.trim()) return { error: 'instructions is required.' };

      await jobStore.appendEvent(job.id, 'revision_requested_by_user', { requestedBy: context.userId });
      const final = await jobRunner.reviseJob(job, instructions);
      const revisionOk = final.status === 'awaiting_approval' && !final.result?.lastRevisionFailed;
      return {
        success: revisionOk,
        status: final.status,
        message: final.status === 'awaiting_approval'
          ? (final.result?.lastRevisionFailed
            ? `The revision attempt failed: ${final.result.lastRevisionError}. The original PR is untouched and still awaiting your approval.`
            : (final.result?.lastRevisionNote || 'Pushed the requested changes to the same pull request(s) — still awaiting your approval, nothing merged.'))
          : `Revision ended with status "${final.status}": ${final.errorMessage || ''}`,
        job: final,
      };
    },
  },

  {
    name: 'dev_approve_job',
    description:
      "Approves an 'awaiting_approval' AIDA job — merges its real PR(s) into main. SAFETY — this is a real, " +
      "irreversible action: call this WITHOUT confirmed first, it returns a preview instead of merging anything. " +
      "Read that preview back to the user (which repo(s)/PR(s) this would merge) and wait for their explicit yes " +
      "in their NEXT message. Only then call this again with the exact same jobId plus confirmed: true.",
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    requiredAdminRole: 'super_admin',
    // The MCP connector uses repo_merge_pr instead (codingAgentRaw.js) —
    // same two-step confirm-then-act UX, but merging the sandbox's own
    // tracked PR rather than an arbitrary job id.
    hiddenFromMcp: true,
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        confirmed: { type: 'boolean', description: 'Only set true after the user has explicitly confirmed approval, in a later message.' },
      },
      required: ['jobId'],
    },
    async handler(context, { jobId, confirmed }) {
      const job = await jobStore.getJob(jobId);
      if (!job) return { error: `No job found with id "${jobId}".` };
      if (job.status !== 'awaiting_approval') return { error: `Job ${jobId} is not awaiting approval (status: ${job.status}) — nothing to approve.` };

      if (!confirmed) {
        return {
          status: 'needs_confirmation',
          preview: describeJob(job),
          instruction: 'Read this preview back to the user and ask them to confirm before merging. Do NOT merge anything until they explicitly say yes in their next message — then call this tool again with confirmed: true.',
        };
      }

      const approved = await jobStore.updateJobStatus(job.id, 'approved');
      await jobStore.appendEvent(job.id, 'approved', { approvedBy: context.userId });
      jobRunner.emitJobUpdate(approved);
      const final = await jobRunner.resumeApproved(approved);
      return { success: final.status === 'completed', status: final.status, job: final };
    },
  },

  {
    name: 'dev_reject_job',
    description:
      "Rejects an 'awaiting_approval' AIDA job — closes its PR(s) without merging, and never touches main. " +
      "SAFETY: call this WITHOUT confirmed first to preview what would be closed; only call again with " +
      "confirmed: true after the user explicitly confirms in their next message.",
    requiredModules: [MASTERADMIN_SENTINEL_MODULE],
    requiredAdminRole: 'super_admin',
    // The MCP connector uses repo_close_pr instead (codingAgentRaw.js).
    hiddenFromMcp: true,
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        confirmed: { type: 'boolean', description: 'Only set true after the user has explicitly confirmed rejection, in a later message.' },
      },
      required: ['jobId'],
    },
    async handler(context, { jobId, confirmed }) {
      const job = await jobStore.getJob(jobId);
      if (!job) return { error: `No job found with id "${jobId}".` };
      if (job.status !== 'awaiting_approval') return { error: `Job ${jobId} is not awaiting approval (status: ${job.status}) — nothing to reject.` };

      if (!confirmed) {
        return {
          status: 'needs_confirmation',
          preview: describeJob(job),
          instruction: 'Read this preview back to the user and ask them to confirm before rejecting. Only call this tool again with confirmed: true after they explicitly say yes.',
        };
      }

      await jobRunner.runOnReject(job);
      const rejected = await jobStore.updateJobStatus(job.id, 'rejected');
      await jobStore.appendEvent(job.id, 'rejected', { rejectedBy: context.userId });
      jobRunner.emitJobUpdate(rejected);
      return { success: true, job: rejected };
    },
  },
];
