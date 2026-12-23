const express = require('express');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const coreDb = require('../db/core');
const { requireMasterAdminAidaAuth } = require('../aida/auth');
const { issueToken } = require('../utils/auth');
const { verifyPkce } = require('../utils/mcp/pkce');
const { createCode, consumeCode } = require('../utils/mcp/authCodeStore');
const { upsertConnection, getByRefreshToken, rotateRefreshToken, listForUser, revoke } = require('../utils/mcp/connectionStore');
const { getMasterAdminSsoMsalClient } = require('../utils/masterAdminSsoClient');

/**
 * The master-admin variant of src/routes/mcpOauth.js — same OAuth 2.1 + PKCE
 * + Dynamic Client Registration surface, mounted at the fixed path
 * /api/masteradmin/oauth (there's no tenant slug to key off here: a
 * master/group admin isn't scoped to one company's database).
 *
 * Everything below is a straight port of mcpOauth.js with three
 * substitutions: the backing tables live in OGCore (coreDb) instead of a
 * tenant database (req.db); the loopback login call hits
 * /api/masteradmin/login instead of /api/:slug/users/login; and the minted
 * access token is masteradmin-shaped (adminId/adminRole/groupId) instead of
 * tenant-shaped (userId/slug) — verified downstream by the unmodified
 * requireMasterAdminAidaAuth middleware (src/aida/auth.js), the same way the
 * tenant connector's token is verified by the unmodified requireAuth.
 *
 * Every tenant tool already has a masteradmin_<tool>-prefixed cross-company
 * counterpart (src/aida/tools/masteradminCrossTenant.js) that takes an
 * explicit companySlug argument and is scoped to exactly the companies this
 * admin's own group already sees — so this connector gets full cross-company
 * query access for free, with zero new tool code.
 */
const router = express.Router();

const ACCESS_TOKEN_TTL = '45m';
const ACCESS_TOKEN_TTL_SECONDS = 45 * 60;
const SCOPE = 'aida_tools';

// authCodeStore/connectionStore default to the TENANT table names
// (mcp_oauth_authorization_codes / mcp_oauth_connections), which don't exist
// in OGCore — this connector's rows live in the masteradmin_-prefixed tables
// created by patch_23, so every call below passes the table name explicitly.
const CODES_TABLE = 'masteradmin_mcp_oauth_authorization_codes';
const CONNECTIONS_TABLE = 'masteradmin_mcp_oauth_connections';

// Loopback calls (this route's own /authorize/submit, below) always look
// like they come from 127.0.0.1 — see src/middleware/loginRateLimit.js's
// `skip` for why that's exempted there. This route's own request IS the
// real caller's IP, so this is the correct place to throttle brute-forcing.
const mcpLoginRateLimit = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'invalid_grant', error_description: 'Too many login attempts. Please try again in a few minutes.' },
});

function stripPassword(a) {
  if (!a) return a;
  const { password_hash, ...safe } = a;
  return safe;
}

async function findClient(clientId) {
  const row = await coreDb('masteradmin_mcp_oauth_clients').where({ client_id: clientId }).first();
  if (!row) return null;
  let redirectUris = [];
  try { redirectUris = JSON.parse(row.redirect_uris); } catch { /* leave empty — treated as "no valid redirect_uri" below */ }
  return { ...row, redirectUris };
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Same external-script approach as mcpOauth.js's AUTHORIZE_JS, and for the
// same reason (Claude Desktop's embedded webview blocks both inline
// <script> and native <form> POSTs) — see that file's own comment for the
// full story. Identical script, just posting to this router's own fixed
// /authorize/submit path instead of a per-slug one.
const AUTHORIZE_JS = `(function () {
  var form = document.getElementById('loginForm');
  var errBox = document.getElementById('errBox');
  if (!form || !window.fetch) return;
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    var prevText = btn.textContent;
    btn.textContent = 'Signing in\u2026';
    var body = new URLSearchParams(new FormData(form));
    fetch(form.getAttribute('action'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
      body: body.toString(),
    })
      .then(function (res) { return res.json().then(function (data) { return { ok: res.ok, data: data }; }); })
      .then(function (result) {
        if (result.ok && result.data.redirect_url) {
          window.location.href = result.data.redirect_url;
          return;
        }
        errBox.textContent = (result.data && (result.data.error_description || result.data.error)) || 'Sign-in failed.';
        errBox.style.display = 'block';
        btn.disabled = false;
        btn.textContent = prevText;
      })
      .catch(function () {
        errBox.textContent = 'Something went wrong \u2014 please try again.';
        errBox.style.display = 'block';
        btn.disabled = false;
        btn.textContent = prevText;
      });
  });
})();
`;

/** Renders the login/consent page. `error` (optional) is shown above the form. */
function renderAuthorizePage({ params, error }) {
  const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope']
    .map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(params[k] || '')}">`)
    .join('\n');
  const ssoQuery = new URLSearchParams(params).toString();
  const ssoBlock = config.microsoftSso.enabled
    ? `<a class="sso" href="/api/masteradmin/oauth/sso-start?${ssoQuery}">Sign in with Microsoft</a>`
    : '';
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Connect Claude — OG Track Master Admin</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body{font-family:system-ui,sans-serif;background:#f4f5f8;color:#1b1f2e;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;}
  .card{background:#fff;border:1px solid #dde1e8;border-radius:12px;padding:32px;max-width:360px;width:100%;}
  h1{font-size:18px;margin:0 0 6px;}
  p.sub{color:#5a6276;font-size:14px;margin:0 0 20px;}
  label{display:block;font-size:13px;font-weight:600;margin:14px 0 4px;}
  input[type=email],input[type=password]{width:100%;padding:9px 10px;border:1px solid #d8dce6;border-radius:8px;font-size:14px;box-sizing:border-box;}
  button{width:100%;margin-top:18px;padding:10px;border:none;border-radius:8px;background:#4a3fd6;color:#fff;font-size:14px;font-weight:600;cursor:pointer;}
  button:disabled{opacity:0.6;cursor:default;}
  .sso{display:block;text-align:center;margin-top:12px;padding:10px;border:1px solid #d8dce6;border-radius:8px;color:#1b1f2e;text-decoration:none;font-size:14px;}
  .err{background:#fdecec;color:#9c2f2f;border:1px solid #f3c9c9;border-radius:8px;padding:10px 12px;font-size:13px;margin-bottom:14px;}
</style></head>
<body><div class="card">
  <h1>Connect Claude — Master Admin</h1>
  <p class="sub">Sign in with your OG Track master/group-admin account. Claude will only be able to see the companies your own admin account already sees.</p>
  <div id="errBox"${error ? '' : ' style="display:none"'} class="err">${escapeHtml(error || '')}</div>
  <form id="loginForm" method="POST" action="/api/masteradmin/oauth/authorize/submit">
    ${hidden}
    <label>Email</label>
    <input type="email" name="email" required autofocus>
    <label>Password</label>
    <input type="password" name="password" required>
    <button type="submit">Sign in &amp; connect</button>
  </form>
  ${ssoBlock}
</div>
<script src="/api/masteradmin/oauth/authorize.js"></script>
</body></html>`;
}

function validateAuthorizeParams(q) {
  if (q.response_type !== 'code') return 'response_type must be "code"';
  if (!q.client_id) return 'client_id is required';
  if (!q.redirect_uri) return 'redirect_uri is required';
  if (!q.code_challenge) return 'code_challenge is required';
  if (q.code_challenge_method && q.code_challenge_method !== 'S256') return 'only code_challenge_method=S256 is supported';
  return null;
}

// ── POST /register — RFC 7591 Dynamic Client Registration (minimal subset) ──
router.post('/register', async (req, res) => {
  try {
    const { client_name: clientName, redirect_uris: redirectUris } = req.body || {};
    if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
      return res.status(400).json({ error: 'invalid_client_metadata', error_description: 'redirect_uris must be a non-empty array' });
    }
    for (const uri of redirectUris) {
      try { new URL(uri); } catch { return res.status(400).json({ error: 'invalid_client_metadata', error_description: `invalid redirect_uri: ${uri}` }); }
    }
    const clientId = require('crypto').randomBytes(16).toString('hex');
    await coreDb('masteradmin_mcp_oauth_clients').insert({
      client_id: clientId,
      client_name: clientName || null,
      redirect_uris: JSON.stringify(redirectUris),
      created_at: new Date(),
    });
    res.status(201).json({
      client_id: clientId,
      client_name: clientName || null,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  } catch (e) { res.status(500).json({ error: 'server_error', error_description: e.message }); }
});

// ── GET /authorize.js — the login page's client-side script (same-origin
// file, not inline — see AUTHORIZE_JS above) ────────────────────────────────
router.get('/authorize.js', (req, res) => {
  res.type('application/javascript').send(AUTHORIZE_JS);
});

// ── GET /authorize — shows the login/consent page ───────────────────────────
router.get('/authorize', async (req, res) => {
  const badParam = validateAuthorizeParams(req.query);
  if (badParam) return res.status(400).json({ error: 'invalid_request', error_description: badParam });

  const client = await findClient(req.query.client_id);
  if (!client) return res.status(400).json({ error: 'invalid_client', error_description: 'Unknown client_id — register first.' });
  if (!client.redirectUris.includes(req.query.redirect_uri)) {
    return res.status(400).json({ error: 'invalid_request', error_description: 'redirect_uri does not match a registered URI for this client.' });
  }
  res.type('html').send(renderAuthorizePage({ params: req.query }));
});

// ── POST /authorize/submit — password login path ───────────────────────────
// Loops back into the real /api/masteradmin/login endpoint (same loopback
// pattern mcpOauth.js already uses) so sso_only/pending/rejected/login-audit
// behavior is 100% reused, never reimplemented. Rate limiting is the one
// exception: that loopback call always looks like it comes from 127.0.0.1
// (/api/masteradmin/login's own limiter is exempted for loopback callers —
// src/middleware/loginRateLimit.js), so this route applies its own
// (mcpLoginRateLimit, above), keyed on this request's real caller IP.
router.post('/authorize/submit', mcpLoginRateLimit, express.urlencoded({ extended: false }), async (req, res) => {
  const body = req.body || {};
  // See mcpOauth.js's identical comment — JSON mode (Accept: application/json)
  // is used by this page's own fetch()-based script; a raw form POST (no
  // Accept header) still gets the original redirect/re-render behavior.
  const wantsJson = (req.headers.accept || '').includes('application/json');
  const authParams = {
    response_type: 'code',
    client_id: body.client_id,
    redirect_uri: body.redirect_uri,
    code_challenge: body.code_challenge,
    code_challenge_method: body.code_challenge_method || 'S256',
    scope: body.scope,
  };
  const badParam = validateAuthorizeParams(authParams);
  if (badParam) return res.status(400).json({ error: 'invalid_request', error_description: badParam });

  const client = await findClient(authParams.client_id);
  if (!client || !client.redirectUris.includes(authParams.redirect_uri)) {
    return res.status(400).json({ error: 'invalid_request', error_description: 'Unknown client or redirect_uri mismatch.' });
  }

  const fail = (error) => wantsJson
    ? res.status(400).json({ error: 'invalid_grant', error_description: error })
    : res.type('html').send(renderAuthorizePage({ params: { ...authParams, state: body.state }, error }));

  try {
    const loginUrl = new URL('/api/masteradmin/login', config.aida.internalBaseUrl);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    let loginRes;
    try {
      loginRes = await fetch(loginUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: body.email, password: body.password }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
    const loginData = await loginRes.json().catch(() => ({}));
    if (!loginRes.ok) return fail(loginData.error || 'Sign-in failed.');

    const admin = stripPassword(loginData.admin);
    const code = await createCode(coreDb, {
      clientId: authParams.client_id,
      userId: admin.id,
      role: 'masteradmin',
      redirectUri: authParams.redirect_uri,
      codeChallenge: authParams.code_challenge,
      codeChallengeMethod: authParams.code_challenge_method,
      scope: SCOPE,
    }, CODES_TABLE);
    const redirect = new URL(authParams.redirect_uri);
    redirect.searchParams.set('code', code);
    if (body.state) redirect.searchParams.set('state', body.state);
    if (wantsJson) return res.json({ redirect_url: redirect.toString() });
    res.redirect(redirect.toString());
  } catch (e) {
    if (e.name === 'AbortError') return fail('Sign-in timed out — please try again.');
    fail(e.message || 'Something went wrong — please try again.');
  }
});

// ── GET /sso-start — hands off into the existing Microsoft SSO flow ────────
// Builds a signed state (type: masteradmin_sso_state_mcp) carrying this
// whole in-progress authorize request, so masteradmin.js's /sso/callback can
// complete it directly instead of handing back to the frontend — same
// technique as mcpOauth.js's tenant_sso_state_mcp branch in tenantSso.js.
router.get('/sso-start', async (req, res) => {
  if (!config.microsoftSso.enabled) return res.status(503).json({ error: 'Microsoft SSO is not configured on this server.' });
  const badParam = validateAuthorizeParams(req.query);
  if (badParam) return res.status(400).json({ error: 'invalid_request', error_description: badParam });

  const client = await findClient(req.query.client_id);
  if (!client || !client.redirectUris.includes(req.query.redirect_uri)) {
    return res.status(400).json({ error: 'invalid_request', error_description: 'Unknown client or redirect_uri mismatch.' });
  }

  try {
    const state = jwt.sign({
      type: 'masteradmin_sso_state_mcp',
      mcp: {
        clientId: req.query.client_id,
        redirectUri: req.query.redirect_uri,
        codeChallenge: req.query.code_challenge,
        codeChallengeMethod: req.query.code_challenge_method || 'S256',
        scope: SCOPE,
        clientState: req.query.state || null,
      },
    }, config.app.jwtSecret, { expiresIn: '10m' });
    const url = await getMasterAdminSsoMsalClient().getAuthCodeUrl({
      scopes: ['openid', 'profile', 'email'],
      redirectUri: config.microsoftSso.redirectUri,
      state,
    });
    res.redirect(url);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /token — authorization_code and refresh_token grants ──────────────
router.post('/token', express.urlencoded({ extended: false }), async (req, res) => {
  const body = { ...(req.query || {}), ...(req.body || {}) };
  try {
    if (body.grant_type === 'authorization_code') {
      const row = await consumeCode(coreDb, body.code, CODES_TABLE);
      if (!row) return res.status(400).json({ error: 'invalid_grant', error_description: 'Code is invalid, expired, or already used.' });
      if (row.client_id !== body.client_id || row.redirect_uri !== body.redirect_uri) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'client_id/redirect_uri mismatch.' });
      }
      if (!verifyPkce(body.code_verifier, row.code_challenge)) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed.' });
      }
      // Re-fetch the admin row fresh (not just trusting the code's own
      // stored role) so adminRole/groupId reflect the account's CURRENT
      // state, same reasoning as /api/masteradmin/refresh re-checking the
      // account is still active rather than trusting an old token's payload.
      const admin = await coreDb('platform_admins').where({ id: row.user_id }).first();
      if (!admin || admin.status !== 'active') {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'This account is no longer active.' });
      }
      const accessToken = issueToken({
        adminId: admin.id, role: 'masteradmin', adminRole: admin.role || 'super_admin', groupId: admin.group_id || null, token_use: 'mcp',
      }, ACCESS_TOKEN_TTL);
      const refreshToken = await upsertConnection(coreDb, { clientId: row.client_id, userId: admin.id, scope: row.scope }, CONNECTIONS_TABLE);
      return res.json({
        access_token: accessToken, token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL_SECONDS,
        refresh_token: refreshToken, scope: row.scope,
      });
    }

    if (body.grant_type === 'refresh_token') {
      const conn = await getByRefreshToken(coreDb, body.refresh_token, CONNECTIONS_TABLE);
      if (!conn || conn.client_id !== body.client_id) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'Refresh token is invalid, revoked, or does not match client_id.' });
      }
      const admin = await coreDb('platform_admins').where({ id: conn.user_id }).first();
      if (!admin || admin.status !== 'active') {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'This account is no longer active.' });
      }
      const accessToken = issueToken({
        adminId: admin.id, role: 'masteradmin', adminRole: admin.role || 'super_admin', groupId: admin.group_id || null, token_use: 'mcp',
      }, ACCESS_TOKEN_TTL);
      const refreshToken = await rotateRefreshToken(coreDb, conn.id, CONNECTIONS_TABLE);
      return res.json({
        access_token: accessToken, token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL_SECONDS,
        refresh_token: refreshToken, scope: conn.scope,
      });
    }

    res.status(400).json({ error: 'unsupported_grant_type' });
  } catch (e) { res.status(500).json({ error: 'server_error', error_description: e.message }); }
});

// ── Connected-apps endpoints — for a future settings screen ─────────────────
router.get('/connections', requireMasterAdminAidaAuth, async (req, res) => {
  try { res.json(await listForUser(coreDb, req.admin.adminId, CONNECTIONS_TABLE)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/connections/:clientId', requireMasterAdminAidaAuth, async (req, res) => {
  try {
    const removed = await revoke(coreDb, req.admin.adminId, req.params.clientId, CONNECTIONS_TABLE);
    if (!removed) return res.status(404).json({ error: 'No such connection.' });
    res.status(204).end();
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
