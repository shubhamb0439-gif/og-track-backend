/**
 * Job-kind registry. Each kind exports:
 *   - run(job, helpers): called once when the runner picks the job up from
 *     'queued'. Should drive the job to a terminal state itself (completed/
 *     failed) OR to 'awaiting_approval' and then just return — the runner
 *     does not poll a running job, the kind decides when it's done.
 *   - resume(job, helpers) [optional]: called when an 'awaiting_approval'
 *     job is approved, to continue from wherever it left off. Kinds with no
 *     approval gate don't need this.
 *   - onReject(job, helpers) [optional]: called when an 'awaiting_approval'
 *     job is rejected, BEFORE the job itself is marked 'rejected' — for a
 *     kind that left something real in flight (e.g. dev_repo_fix's open PR)
 *     that needs cleaning up on rejection, not just a DB status flip. Kinds
 *     with nothing to clean up don't need this.
 * helpers = { appendEvent(event, detail), updateStatus(status, extra) }
 *
 * noop/noop_gated are synthetic, test-only kinds proving the job machinery
 * itself works (happy path + approval gate). dev_diagnose is the first real
 * one — registers here the exact same way; jobRunner.js and the routes
 * never had to change to add it. dev_repo_fix (phase 1 of the coding-agent
 * plan, see docs/AIDA_PHASE1_SELF_FIX_PLAN.md) is the first kind to use
 * resume + onReject together — approve merges its PR, reject closes it.
 */
const kinds = {
  noop: {
    async run(job, { appendEvent, updateStatus }) {
      await appendEvent(job.id, 'started');
      await new Promise((resolve) => setTimeout(resolve, 500)); // stand-in for "did some work"
      await updateStatus(job.id, 'completed', { result: { message: 'noop job finished with nothing to do' } });
      await appendEvent(job.id, 'completed');
    },
  },

  noop_gated: {
    async run(job, { appendEvent, updateStatus }) {
      await appendEvent(job.id, 'started');
      await new Promise((resolve) => setTimeout(resolve, 500));
      await updateStatus(job.id, 'awaiting_approval');
      await appendEvent(job.id, 'awaiting_approval', { note: 'synthetic gate — approve or reject to continue' });
    },
    async resume(job, { appendEvent, updateStatus }) {
      await updateStatus(job.id, 'completed', { result: { message: 'noop_gated job finished after approval' } });
      await appendEvent(job.id, 'completed');
    },
  },

  dev_diagnose: require('./devDiagnose'),
  dev_repo_fix: require('./devFix'),
  // Phase 2: builds a whole new module across the backend AND frontend repos
  // at once (see docs/AIDA_PHASE2_MODULE_BUILDER_PLAN.md) — resume merges
  // BOTH PRs, onReject closes BOTH and tears down the live preview it booted.
  create_module: require('./createModule'),
  // Bespoke per-company module forking — copies an existing base module's
  // route file into a new per-company variant and edits ONLY the copy (see
  // forkModule.js's own header for the full design). resume() merges the PR,
  // writes companies.module_overrides, and provisions any new schema file
  // against the real target company's tenant DB — NOT a shared staging DB.
  fork_module: require('./forkModule'),
  // AIDA roadmap item 4b: tenant-facing "report a bug/feature" button.
  // Two stages, two separate human-approval gates:
  //   user_reported_issue (stage 1, "plan") — classifies frontend/backend,
  //     writes a short plan of action, notifies the master admin (WhatsApp)
  //     and this company's manager/developer/tester (in-app Messages
  //     module), then waits for approval. Nothing is cloned/built yet.
  //   user_reported_issue_build (stage 2, "build") — only ever created by
  //     stage 1's resume() once the plan is approved. Same sandbox/coding-
  //     agent/PR/approval pipeline as dev_repo_fix, targeting the repo
  //     stage 1 already resolved.
  user_reported_issue: require('./userReportedIssue'),
  user_reported_issue_build: require('./userReportedIssueBuild'),
  // AIDA roadmap item 8.5 — "self-evolving": AIDA proposes a plan when it
  // detects it couldn't help with something (see capabilityGapDetector.js,
  // hooked into routes/aida.js's runConversationTurn). Same plan-first-gate
  // shape as user_reported_issue, but resume() hands straight to a plain
  // dev_repo_fix job — no separate "_build" stage needed, see the file's own
  // header comment for why.
  capability_gap_proposal: require('./capabilityGapProposal'),
  // AIDA roadmap item 14, Component C — generates a real pptx/xlsx/docx/pdf
  // via Anthropic's own pre-built Agent Skills (server-side sandbox, not
  // this app's coding-agent sandbox). No approval gate — never touches OG
  // Track's own repos/data. See generateDocument.js's own header for why
  // this has to be a background job (a real test took 157 seconds).
  generate_document: require('./generateDocument'),
};

function getJobKind(kind) {
  return kinds[kind] || null;
}

module.exports = { getJobKind, kinds };
