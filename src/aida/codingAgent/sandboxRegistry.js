/**
 * In-memory registry of coding-agent sandboxes opened via the MCP connector's
 * raw `repo_*` tools (src/aida/tools/codingAgentRaw.js). Every MCP tool call
 * is handled statelessly per-HTTP-request (mcpMasterAdminServer.js builds a
 * fresh McpServer/context on every POST), so a sandbox opened by one tool
 * call needs to be found again by a LATER, separate tool call in the same
 * chat — this plain module-level Map is that cross-call memory, same pattern
 * as masteradminCrossTenant.js's companiesCacheByScope.
 *
 * Not persisted anywhere — a server restart loses every open sandbox, same
 * as it always would have (the underlying clone is disposable either way).
 */

// Matches the MCP access token TTL (mcpMasterAdminOauth.js's ACCESS_TOKEN_TTL,
// 45m) — no reason for a sandbox to outlive the token that was used to open
// it, and reusing that number means one fewer constant to keep in sync.
const IDLE_TTL_MS = 45 * 60 * 1000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

const sessions = new Map();

function makeSandboxId() {
  return `sbx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * `entry` shape: { sandboxId, sandbox, repo, mode, branchName, existingFiles
 * (Set), insertOnlyFiles, prNumber, prUrl, forkContext (optional),
 * createdByUserId, createdAt, lastUsedAt }
 */
function create(entry) {
  const sandboxId = makeSandboxId();
  const now = Date.now();
  sessions.set(sandboxId, { ...entry, sandboxId, createdAt: now, lastUsedAt: now });
  return sandboxId;
}

/** Returns the entry only if it exists AND belongs to this caller — prevents one admin's Claude session from reaching into another admin's in-flight sandbox. Bumps lastUsedAt on every successful access. */
function get(sandboxId, userId) {
  const entry = sessions.get(sandboxId);
  if (!entry) return null;
  if (entry.createdByUserId !== userId) return null;
  entry.lastUsedAt = Date.now();
  return entry;
}

async function close(sandboxId, userId) {
  const entry = get(sandboxId, userId);
  if (!entry) return false;
  sessions.delete(sandboxId);
  try {
    await entry.sandbox.cleanup();
  } catch (e) {
    console.error(`[aida] sandboxRegistry: cleanup failed for ${sandboxId}:`, e.message);
  }
  return true;
}

async function sweepIdle() {
  const now = Date.now();
  for (const [sandboxId, entry] of sessions) {
    if (now - entry.lastUsedAt > IDLE_TTL_MS) {
      sessions.delete(sandboxId);
      try {
        await entry.sandbox.cleanup();
      } catch (e) {
        console.error(`[aida] sandboxRegistry: idle cleanup failed for ${sandboxId}:`, e.message);
      }
    }
  }
}

// Only one interval for the whole process, regardless of how many times this
// module is required — guarded the same way other process-lifetime timers in
// this codebase are.
if (!global.__aidaSandboxRegistrySweepStarted) {
  global.__aidaSandboxRegistrySweepStarted = true;
  setInterval(() => { sweepIdle().catch((e) => console.error('[aida] sandboxRegistry sweep failed:', e.message)); }, SWEEP_INTERVAL_MS).unref();
}

module.exports = { create, get, close, _sessions: sessions, IDLE_TTL_MS };
