const { randomToken } = require('./pkce');

/**
 * DB access for mcp_oauth_connections (19_module_mcp_connector.sql) — the
 * "Connected apps" record behind a Claude connection: one row per
 * (clientId, userId), holding a revocable refresh handle. Unlike
 * ai_oauth_connections (OGCore, cross-tenant AIDA connectors), this lives in
 * the TENANT db, same reasoning as scheduling's calendar connections before
 * it — this is a real gated module (requireModule('mcp_connector')), not a
 * cross-cutting layer.
 */

/**
 * Upsert — re-authorizing a client this user already connected (e.g.
 * reconnecting after a revoke, or a second consent) replaces its refresh
 * token and un-revokes it in place, rather than erroring on the unique
 * (client_id, user_id) index. Returns the new refresh token.
 */
async function upsertConnection(db, { clientId, userId, scope }, table = 'mcp_oauth_connections') {
  const refreshToken = randomToken(32);
  const existing = await db(table).where({ client_id: clientId, user_id: userId }).first();
  if (existing) {
    await db(table).where({ id: existing.id }).update({
      refresh_token: refreshToken,
      scope: scope || null,
      revoked_at: null,
      updated_at: new Date(),
    });
    return refreshToken;
  }
  await db(table).insert({
    client_id: clientId,
    user_id: userId,
    refresh_token: refreshToken,
    scope: scope || null,
    created_at: new Date(),
  });
  return refreshToken;
}

/** Looks up a still-valid (not revoked) connection by its refresh token. Returns null if missing/revoked. */
async function getByRefreshToken(db, refreshToken, table = 'mcp_oauth_connections') {
  const row = await db(table).where({ refresh_token: refreshToken }).first();
  if (!row || row.revoked_at) return null;
  return row;
}

/** Rotates the refresh token on a connection row (standard refresh-token-rotation practice) and returns the new one. */
async function rotateRefreshToken(db, connectionId, table = 'mcp_oauth_connections') {
  const refreshToken = randomToken(32);
  await db(table).where({ id: connectionId }).update({
    refresh_token: refreshToken,
    last_used_at: new Date(),
    updated_at: new Date(),
  });
  return refreshToken;
}

/** Every connection a user has (for a future "Connected apps" settings screen). */
async function listForUser(db, userId, table = 'mcp_oauth_connections') {
  return db(table)
    .where({ user_id: userId })
    .whereNull('revoked_at')
    .select('id', 'client_id', 'scope', 'last_used_at', 'created_at');
}

/** Returns true if a connection existed and was revoked, false if there was nothing to revoke (caller turns that into a 404). */
async function revoke(db, userId, clientId, table = 'mcp_oauth_connections') {
  const updated = await db(table)
    .where({ user_id: userId, client_id: clientId })
    .whereNull('revoked_at')
    .update({ revoked_at: new Date(), updated_at: new Date() });
  return updated > 0;
}

module.exports = { upsertConnection, getByRefreshToken, rotateRefreshToken, listForUser, revoke };
