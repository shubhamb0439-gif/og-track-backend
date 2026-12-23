const express = require('express');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const requireModule = require('../middleware/requireModule');
const { requireAuth, issueToken } = require('../utils/auth');
const { verifyPkce } = require('../utils/mcp/pkce');
const { createCode, consumeCode } = require('../utils/mcp/authCodeStore');
const { upsertConnection, getByRefreshToken, rotateRefreshToken, listForUser, revoke } = require('../utils/mcp/connectionStore');
const { getTenantSsoMsalClient } = require('../utils/tenantSsoClient');

/**
 * The OAuth 2.1 + PKCE authorization-server surface for the MCP connector —
 * mounted at /api/:slug/oauth, behind resolveTenant (so a bad/suspended slug
 * 404s/403s before anything below runs, same as every other module).
 *
 * This is the ONLY new auth-verification code this feature adds. The
 * resource server (src/routes/mcpServer.js, /api/:slug/mcp) needs none —
 * it reuses the unmodified requireAuth middleware, because the access token
 * minted at the bottom of this file IS a real issueToken() output.
 */
const router = express.Router();

const ACCESS_TOKEN_TTL = '45m';
const ACCESS_TOKEN_TTL_SECONDS = 45 * 60;
const SCOPE = 'aida_tools'; // coarse by design — real enforcement is module+role, two layers down

// This route's own request IS the real caller's IP (unlike the loopback call
// it makes into /users/login below, which src/middleware/loginRateLimit.js
// now exempts from its limiter for exactly this reason) — so this is the
// correct place to throttle MCP login brute-forcing.
const mcpLoginRateLimit = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'invalid_grant', error_description: 'Too many login attempts. Please try again in a few minutes.' },
});

router.use(requireModule('mcp_connector'));

function stripPassword(u) {
  if (!u) return u;
  const { password_hash, ...safe } = u;
  return safe;
}

async function findClient(db, clientId) {
  const row = await db('mcp_oauth_clients').where({ client_id: clientId }).first();
  if (!row) return null;
  let redirectUris = [];
  try { redirectUris = JSON.parse(row.redirect_uris); } catch { /* leave empty — treated as "no valid redirect_uri" below */ }
  return { ...row, redirectUris };
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Some embedded OAuth webviews (seen in Claude Desktop's connector setup)
// apply a strict Content-Security-Policy that blocks BOTH a native
// <form method="POST"> submit ("form-action 'self'") AND an inline
// <script> ("script-src 'self'", no 'unsafe-inline'/nonce/hash) — so this
// has to be an external file served from this same origin (satisfies
// 'self' in script-src) rather than an inline <script> block. Once it can
// run, it does a fetch() + location.href navigation instead of a form
// submit, which isn't a form submission and so isn't subject to
// form-action either (matching how the plain <a href> SSO link already
// works fine in the same webview). Falls back to a normal form submit
// (server still supports it) if fetch itself is unavailable.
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
function renderAuthorizePage({ slug, companyName, params, error }) {
  const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope']
    .map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(params[k] || '')}">`)
    .join('\n');
  const ssoQuery = new URLSearchParams(params).toString();
  const ssoBlock = config.tenantSso.enabled
    ? `<a class="sso" href="/api/${encodeURIComponent(slug)}/oauth/sso-start?${ssoQuery}">Sign in with Microsoft</a>`
    : '';
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Connect Claude to ${escapeHtml(companyName)}</title>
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
  <h1>Connect Claude to ${escapeHtml(companyName)}</h1>
  <p class="sub">Sign in with your OG Track account. Claude will only be able to do what your own role already allows.</p>
  <div id="errBox"${error ? '' : ' style="display:none"'} class="err">${escapeHtml(error || '')}</div>
  <form id="loginForm" method="POST" action="/api/${encodeURIComponent(slug)}/oauth/authorize/submit">
    ${hidden}
    <label>Email</label>
    <input type="email" name="email" required autofocus>
    <label>Password</label>
    <input type="password" name="password" required>
    <button type="submit">Sign in &amp; connect</button>
  </form>
  ${ssoBlock}
</div>
<script src="/api/${encodeURIComponent(slug)}/oauth/authorize.js"></script>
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
// Public client only (PKCE, no client secret) — Claude's MCP client
// self-registers the first time a user connects; we never hand out a
// pre-made client_id/secret the way Google/Microsoft/Zoom app credentials
// work elsewhere in this codebase.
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
    await req.db('mcp_oauth_clients').insert({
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

// ── GET /authorize.js — the login page's client-side script, as a same-
// origin file (see AUTHORIZE_JS above for why this can't be inline) ─────────
router.get('/authorize.js', (req, res) => {
  res.type('application/javascript').send(AUTHORIZE_JS);
});

// ── GET /authorize — shows the login/consent page ───────────────────────────
router.get('/authorize', async (req, res) => {
  const badParam = validateAuthorizeParams(req.query);
  if (badParam) return res.status(400).json({ error: 'invalid_request', error_description: badParam });

  const client = await findClient(req.db, req.query.client_id);
  if (!client) return res.status(400).json({ error: 'invalid_client', error_description: 'Unknown client_id — register first.' });
  if (!client.redirectUris.includes(req.query.redirect_uri)) {
    return res.status(400).json({ error: 'invalid_request', error_description: 'redirect_uri does not match a registered URI for this client.' });
  }

  res.type('html').send(renderAuthorizePage({
    slug: req.company.slug,
    companyName: req.company.name,
    params: req.query,
  }));
});

// ── POST /authorize/submit — password login path ───────────────────────────
// Loops back into the real /api/:slug/users/login endpoint (same loopback
// pattern src/aida/apiClient.js already uses) so sso_only/pending/rejected/
// login-audit behavior is 100% reused, never reimplemented. Rate limiting is
// the one exception: the loopback call always looks like it comes from
// 127.0.0.1, so /users/login's own limiter is exempted for loopback callers
// and this route applies its own (mcpLoginRateLimit, above), keyed on this
// request's real caller IP instead.
router.post('/authorize/submit', mcpLoginRateLimit, express.urlencoded({ extended: false }), async (req, res) => {
  const body = req.body || {};
  // The login page's own inline script (see renderAuthorizePage) calls this
  // endpoint via fetch() with Accept: application/json, since a native form
  // POST gets silently blocked by some embedded OAuth webviews' CSP
  // (form-action 'self') — seen in Claude Desktop's connector setup. JSON
  // mode returns { redirect_url } / { error, error_description } instead of
  // doing an HTML redirect/re-render, so the page's own script can navigate
  // or show the error itself. A raw form POST (no Accept header, e.g. a
  // non-JS fallback or a direct API caller) still gets the original
  // redirect/re-render behavior, unchanged.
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

  const client = await findClient(req.db, authParams.client_id);
  if (!client || !client.redirectUris.includes(authParams.redirect_uri)) {
    return res.status(400).json({ error: 'invalid_request', error_description: 'Unknown client or redirect_uri mismatch.' });
  }

  const fail = (error) => wantsJson
    ? res.status(400).json({ error: 'invalid_grant', error_description: error })
    : res.type('html').send(renderAuthorizePage({
      slug: req.company.slug, companyName: req.company.name, params: { ...authParams, state: body.state }, error,
    }));

  try {
    const loginUrl = new URL(`/api/${req.company.slug}/users/login`, config.aida.internalBaseUrl);
    // Fails fast instead of hanging if the internal loopback is ever slow/
    // unreachable (seen once as a stuck submit button with no error shown —
    // this turns that into a clear, retryable message).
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

    const user = stripPassword(loginData.user);
    const code = await createCode(req.db, {
      clientId: authParams.client_id,
      userId: user.id,
      role: user.role,
      redirectUri: authParams.redirect_uri,
      codeChallenge: authParams.code_challenge,
      codeChallengeMethod: authParams.code_challenge_method,
      scope: SCOPE,
    });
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
// Builds a richer signed state (type: tenant_sso_state_mcp) carrying this
// whole in-progress authorize request, so tenantSso.js's shared /callback
// can complete it directly instead of handing back to the frontend.
router.get('/sso-start', async (req, res) => {
  if (!config.tenantSso.enabled) return res.status(503).json({ error: 'Microsoft SSO is not configured on this server.' });
  const badParam = validateAuthorizeParams(req.query);
  if (badParam) return res.status(400).json({ error: 'invalid_request', error_description: badParam });

  const client = await findClient(req.db, req.query.client_id);
  if (!client || !client.redirectUris.includes(req.query.redirect_uri)) {
    return res.status(400).json({ error: 'invalid_request', error_description: 'Unknown client or redirect_uri mismatch.' });
  }

  try {
    const state = jwt.sign({
      type: 'tenant_sso_state_mcp',
      slug: req.company.slug,
      mcp: {
        clientId: req.query.client_id,
        redirectUri: req.query.redirect_uri,
        codeChallenge: req.query.code_challenge,
        codeChallengeMethod: req.query.code_challenge_method || 'S256',
        scope: SCOPE,
        clientState: req.query.state || null,
      },
    }, config.app.jwtSecret, { expiresIn: '10m' });
    const url = await getTenantSsoMsalClient().getAuthCodeUrl({
      scopes: ['openid', 'profile', 'email'],
      redirectUri: config.tenantSso.redirectUri,
      state,
    });
    res.redirect(url);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /token — authorization_code and refresh_token grants ──────────────
router.post('/token', express.urlencoded({ extended: false }), async (req, res) => {
  const body = { ...(req.query || {}), ...(req.body || {}) }; // OAuth clients may send form-encoded or query — accept either
  try {
    if (body.grant_type === 'authorization_code') {
      const row = await consumeCode(req.db, body.code);
      if (!row) return res.status(400).json({ error: 'invalid_grant', error_description: 'Code is invalid, expired, or already used.' });
      if (row.client_id !== body.client_id || row.redirect_uri !== body.redirect_uri) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'client_id/redirect_uri mismatch.' });
      }
      if (!verifyPkce(body.code_verifier, row.code_challenge)) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed.' });
      }
      const accessToken = issueToken({ userId: row.user_id, role: row.role, slug: req.company.slug, token_use: 'mcp' }, ACCESS_TOKEN_TTL);
      const refreshToken = await upsertConnection(req.db, { clientId: row.client_id, userId: row.user_id, scope: row.scope });
      return res.json({
        access_token: accessToken, token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL_SECONDS,
        refresh_token: refreshToken, scope: row.scope,
      });
    }

    if (body.grant_type === 'refresh_token') {
      const conn = await getByRefreshToken(req.db, body.refresh_token);
      if (!conn || conn.client_id !== body.client_id) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'Refresh token is invalid, revoked, or does not match client_id.' });
      }
      const user = await req.db('users').where({ id: conn.user_id }).first();
      if (!user || user.status !== 'active') {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'This account is no longer active.' });
      }
      const accessToken = issueToken({ userId: user.id, role: user.role, slug: req.company.slug, token_use: 'mcp' }, ACCESS_TOKEN_TTL);
      const refreshToken = await rotateRefreshToken(req.db, conn.id);
      return res.json({
        access_token: accessToken, token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL_SECONDS,
        refresh_token: refreshToken, scope: conn.scope,
      });
    }

    res.status(400).json({ error: 'unsupported_grant_type' });
  } catch (e) { res.status(500).json({ error: 'server_error', error_description: e.message }); }
});

// ── Connected-apps endpoints (requireAuth) — for a future settings screen ──
router.get('/connections', requireAuth, async (req, res) => {
  try { res.json(await listForUser(req.db, req.auth.userId)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/connections/:clientId', requireAuth, async (req, res) => {
  try {
    const removed = await revoke(req.db, req.auth.userId, req.params.clientId);
    if (!removed) return res.status(404).json({ error: 'No such connection.' });
    res.status(204).end();
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
