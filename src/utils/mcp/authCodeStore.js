const { randomToken } = require('./pkce');

const CODE_TTL_MS = 60 * 1000; // 60s — single-use, exchanged almost immediately

/** Creates a short-lived, single-use authorization code row. Returns the raw code string. */
async function createCode(db, { clientId, userId, role, redirectUri, codeChallenge, codeChallengeMethod, scope }, table = 'mcp_oauth_authorization_codes') {
  const code = randomToken(32);
  await db(table).insert({
    code,
    client_id: clientId,
    user_id: userId,
    role,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: codeChallengeMethod || 'S256',
    scope: scope || null,
    expires_at: new Date(Date.now() + CODE_TTL_MS),
    created_at: new Date(),
  });
  return code;
}

/**
 * Atomically consumes a code: only succeeds if it exists, hasn't expired,
 * and hasn't already been consumed — a replayed code (even under a race)
 * never succeeds twice, since the UPDATE's own WHERE clause re-checks
 * `consumed_at IS NULL` at the database level.
 */
async function consumeCode(db, code, table = 'mcp_oauth_authorization_codes') {
  const row = await db(table).where({ code }).first();
  if (!row) return null;
  if (row.consumed_at) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) return null;

  const updated = await db(table)
    .where({ code })
    .whereNull('consumed_at')
    .update({ consumed_at: new Date() });
  if (!updated) return null; // lost the race to another concurrent exchange

  return row;
}

module.exports = { createCode, consumeCode };
