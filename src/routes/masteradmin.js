const express = require('express');
const crypto = require('crypto');
const coreDb = require('../db/core');
const config = require('../config');
const { hashPassword, verifyPassword, issueTokenPair, verifyRefreshToken } = require('../utils/auth');
const { provisionTenant, provisionModulesForExistingCompany } = require('../utils/provisioning');
const { sendWhatsAppMessage } = require('../aida/whatsapp');
const { loginRateLimit } = require('../middleware/loginRateLimit');
const { recordLoginAttempt } = require('../utils/loginAttempts');
const { createHandoffCode, consumeHandoffCode } = require('../utils/ssoHandoff');
const { getMasterAdminSsoMsalClient: getMsalClient } = require('../utils/masterAdminSsoClient');
const { createCode } = require('../utils/mcp/authCodeStore');

const multer = require('multer');
const path = require('path');
const { uploadBuffer } = require('../utils/blobStorage');

// ── Logo uploads for company branding ─────────────────────
// Stored in Azure Blob Storage (not local disk — App Service disk is ephemeral).
// multer.memoryStorage() just buffers the file in RAM briefly; nothing is
// written to disk before it's streamed up to the blob container.
const brandingUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter(_req, file, cb) {
    if (!/^image\/(png|jpeg|svg\+xml)$/.test(file.mimetype)) {
      return cb(new Error('Logo must be a PNG, JPEG, or SVG image'));
    }
    cb(null, true);
  },
});
const router = express.Router();

// ── Middleware: verify masteradmin JWT ───────────────────────────────────────
function requireMasterAdmin(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'No token' });
  try {
    const jwt = require('jsonwebtoken');
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.role !== 'masteradmin') return res.status(403).json({ error: 'Forbidden' });
    req.admin = payload;
    next();
  } catch { res.status(401).json({ error: 'Invalid or expired token' }); }
}

// ── Middleware: requireMasterAdmin, plus only a platform-wide (not
// group-scoped) admin — gates group creation/management and anything else
// that must see across every group. A token minted before groups existed has
// no adminRole at all, which is treated as super_admin (today's only kind of
// admin) rather than locked out.
function requireSuperAdmin(req, res, next) {
  requireMasterAdmin(req, res, () => {
    if ((req.admin.adminRole || 'super_admin') !== 'super_admin') {
      return res.status(403).json({ error: 'Only a super admin can do this.' });
    }
    next();
  });
}

// Builds the JWT payload for a platform_admins row — one place so login,
// /refresh, and the SSO callback can never drift out of sync with each
// other on what a token carries. adminRole/groupId are new (dbo.groups —
// sql/../core/02_platform_groups.sql); a row from before that patch ran has
// role=NULL only if the column itself doesn't exist yet on this server,
// which `admin.role || 'super_admin'` treats as today's only kind of admin.
function adminTokenPayload(admin) {
  return {
    adminId: admin.id, name: admin.name, email: admin.email, role: 'masteradmin',
    adminRole: admin.role || 'super_admin',
    groupId: admin.group_id || null,
  };
}

// ── POST /api/masteradmin/login ──────────────────────────────────────────────
router.post('/login', loginRateLimit, async (req, res) => {
  const { email, password } = req.body;
  // Recorded via a tiny wrapper so every return path below — including the
  // early validation one — logs exactly once, success or failure.
  let logged = false;
  const log = (success) => { if (!logged) { logged = true; recordLoginAttempt({ scope: 'masteradmin', emailTried: email, ip: req.ip, success }); } };
  try {
    if (!email || !password) { log(false); return res.status(400).json({ error: 'email and password required' }); }
    const admin = await coreDb('platform_admins').where({ email: email.toLowerCase() }).first();
    if (!admin) { log(false); return res.status(401).json({ error: 'Invalid email or password' }); }
    if (admin.status !== 'active') { log(false); return res.status(403).json({ error: 'Account is not active' }); }
    // AIDA roadmap item 18 — once an account has been explicitly switched to
    // sso_only, password login is rejected outright regardless of whether
    // the password itself is correct. Not auto-flipped by anything shipped
    // alongside this yet (see /sso/callback) — every existing admin's
    // password login is completely unaffected until this is deliberately
    // turned on for a specific account.
    if (admin.sso_only) {
      log(false);
      return res.status(403).json({ error: 'This account signs in with Microsoft only.', ssoOnly: true, ssoLoginUrl: '/api/masteradmin/sso/login' });
    }
    const ok = await verifyPassword(password, admin.password_hash);
    if (!ok) { log(false); return res.status(401).json({ error: 'Invalid email or password' }); }
    const { token, refreshToken } = issueTokenPair(adminTokenPayload(admin));
    log(true);
    res.json({ token, refreshToken, admin: { id: admin.id, name: admin.name, email: admin.email, profilePictureUrl: admin.profile_picture_url || null } });
  } catch (e) { log(false); res.status(500).json({ error: e.message }); }
});

// ── POST /api/masteradmin/profile-picture — upload/replace the signed-in
// admin's own profile photo. Same blob-storage/multer pattern as company
// logo uploads above; stored in the same public "branding-logos" container
// (already proven, avoids a new Azure resource) under a dedicated prefix.
router.post('/profile-picture', requireMasterAdmin, brandingUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'file is required' });
    const ext = (req.file.mimetype.split('/')[1] || 'png').replace('svg+xml', 'svg');
    const blobName = `profile-pictures/${req.admin.adminId}-${Date.now()}.${ext}`;
    const url = await uploadBuffer(req.file.buffer, blobName, req.file.mimetype);
    await coreDb('platform_admins').where({ id: req.admin.adminId }).update({ profile_picture_url: url });
    res.json({ profilePictureUrl: url });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/masteradmin/refresh ────────────────────────────────────────
// Fixes the "forced to log in again once the access token expires" issue —
// mints a fresh access token from a still-valid refresh token, no password
// needed. Re-checks the admin account still exists and is active (not just
// trusting the refresh token's own payload), same reasoning as the tenant
// version in routes/users.js.
router.post('/refresh', async (req, res) => {
  try {
    const { refreshToken } = req.body || {};
    if (!refreshToken) return res.status(400).json({ error: 'refreshToken is required' });
    let payload;
    try {
      payload = verifyRefreshToken(refreshToken);
    } catch {
      return res.status(401).json({ error: 'Invalid or expired refresh token — please log in again.' });
    }
    if (payload.role !== 'masteradmin') return res.status(403).json({ error: 'Forbidden' });
    const admin = await coreDb('platform_admins').where({ id: payload.adminId }).first();
    if (!admin || admin.status !== 'active') {
      return res.status(401).json({ error: 'This account is no longer active — please log in again.' });
    }
    const { token, refreshToken: newRefreshToken } = issueTokenPair(adminTokenPayload(admin));
    res.json({ token, refreshToken: newRefreshToken });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/masteradmin/sso/login ───────────────────────────────────────────
// AIDA roadmap item 18 — redirects the browser to Microsoft's own sign-in
// page. An ADDITIONAL login path alongside the existing password one, not a
// replacement — nothing about today's /login route changes for an account
// that never uses this.
router.get('/sso/login', async (req, res) => {
  if (!config.microsoftSso.enabled) return res.status(503).json({ error: 'Microsoft SSO is not configured on this server.' });
  try {
    const url = await getMsalClient().getAuthCodeUrl({
      scopes: ['openid', 'profile', 'email'],
      redirectUri: config.microsoftSso.redirectUri,
    });
    res.redirect(url);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/masteradmin/sso/callback ────────────────────────────────────────
// Microsoft redirects the browser back here with an authorization code.
// Exchanges it for tokens, resolves the matching platform_admins row, mints
// the SAME token pair the password login issues (so requireMasterAdmin and
// everything downstream of login stay completely unchanged), then hands the
// browser off to the frontend via a short-lived one-time code rather than
// putting the real JWTs in this redirect's URL (see utils/ssoHandoff.js).
router.get('/sso/callback', async (req, res) => {
  if (!config.microsoftSso.enabled) return res.status(503).json({ error: 'Microsoft SSO is not configured on this server.' });
  // Set only when this callback is completing an in-progress master-admin
  // MCP connector OAuth authorize request (mcpMasterAdminOauth.js's
  // /sso-start) instead of a normal frontend sign-in — see the branch near
  // the bottom of this handler. The ORIGINAL (no `state`) path below is
  // byte-for-byte unchanged when this is null, same technique as
  // tenantSso.js's tenant_sso_state_mcp branch.
  let mcpParams = null;
  const failureRedirect = (message) => {
    if (mcpParams) {
      const url = new URL(mcpParams.redirectUri);
      url.searchParams.set('error', 'access_denied');
      url.searchParams.set('error_description', message);
      if (mcpParams.clientState) url.searchParams.set('state', mcpParams.clientState);
      return res.redirect(url.toString());
    }
    const url = new URL(config.microsoftSso.frontendCallbackUrl);
    url.searchParams.set('error', message);
    return res.redirect(url.toString());
  };

  const { code, error, error_description: errorDescription, state } = req.query;
  if (error) return failureRedirect(errorDescription || error);
  if (!code) return res.status(400).json({ error: 'Missing authorization code' });

  // The existing frontend sign-in flow never sends `state` at all (its own
  // /sso/login above doesn't pass one to getAuthCodeUrl) — only the MCP
  // connector's /sso-start does, so any `state` reaching here was minted by
  // that route and must decode cleanly, or this is treated as a hard
  // failure rather than silently falling back to the frontend flow.
  if (state) {
    try {
      const jwt = require('jsonwebtoken');
      const decoded = jwt.verify(state, config.app.jwtSecret);
      if (decoded.type !== 'masteradmin_sso_state_mcp') throw new Error('bad state');
      mcpParams = decoded.mcp;
    } catch {
      return res.status(400).json({ error: 'This sign-in link is invalid or expired. Please start again from the connector page.' });
    }
  }

  let emailForLog = 'unknown';
  try {
    const result = await getMsalClient().acquireTokenByCode({
      code,
      scopes: ['openid', 'profile', 'email'],
      redirectUri: config.microsoftSso.redirectUri,
    });
    const claims = result.idTokenClaims || {};
    const microsoftOid = claims.oid;
    const email = (claims.preferred_username || claims.email || '').toLowerCase();
    emailForLog = email || 'unknown';
    if (!microsoftOid) throw new Error('Microsoft did not return an account identifier for this sign-in.');

    let admin = await coreDb('platform_admins').where({ microsoft_oid: microsoftOid }).first();
    if (!admin && email) {
      // First-ever SSO login for an existing password-based account — match
      // once by email, then store microsoft_oid so every future login
      // resolves by oid directly (an email can change; oid can't).
      admin = await coreDb('platform_admins').where({ email }).first();
      if (admin) await coreDb('platform_admins').where({ id: admin.id }).update({ microsoft_oid: microsoftOid });
    }
    if (!admin) {
      recordLoginAttempt({ scope: 'masteradmin', emailTried: emailForLog, ip: req.ip, success: false });
      return failureRedirect('No master admin account matches this Microsoft identity. Ask an existing admin to add you first.');
    }
    if (admin.status !== 'active') {
      recordLoginAttempt({ scope: 'masteradmin', emailTried: admin.email, ip: req.ip, success: false });
      return failureRedirect('This account is not active.');
    }

    recordLoginAttempt({ scope: 'masteradmin', emailTried: admin.email, ip: req.ip, success: true });

    if (mcpParams) {
      const mcpCode = await createCode(coreDb, {
        clientId: mcpParams.clientId,
        userId: admin.id,
        role: 'masteradmin',
        redirectUri: mcpParams.redirectUri,
        codeChallenge: mcpParams.codeChallenge,
        codeChallengeMethod: mcpParams.codeChallengeMethod,
        scope: mcpParams.scope,
      });
      const redirectUrl = new URL(mcpParams.redirectUri);
      redirectUrl.searchParams.set('code', mcpCode);
      if (mcpParams.clientState) redirectUrl.searchParams.set('state', mcpParams.clientState);
      return res.redirect(redirectUrl.toString());
    }

    const { token, refreshToken } = issueTokenPair(adminTokenPayload(admin));
    const handoffCode = createHandoffCode({
      token, refreshToken,
      admin: { id: admin.id, name: admin.name, email: admin.email, profilePictureUrl: admin.profile_picture_url || null },
    });
    const url = new URL(config.microsoftSso.frontendCallbackUrl);
    url.searchParams.set('code', handoffCode);
    res.redirect(url.toString());
  } catch (e) {
    recordLoginAttempt({ scope: 'masteradmin', emailTried: emailForLog, ip: req.ip, success: false });
    failureRedirect(e.message);
  }
});

// ── POST /api/masteradmin/sso/exchange ───────────────────────────────────────
// The frontend calls this with the one-time code from /sso/callback's
// redirect to get the real token/refreshToken back in a JSON body — keeps
// the actual JWTs out of the browser URL/history/referrer/server logs.
// Single-use and short-lived (60s): a stale or already-used code is a plain
// 400, meaning "go sign in again," not a crash.
router.post('/sso/exchange', async (req, res) => {
  try {
    const { code } = req.body || {};
    if (!code) return res.status(400).json({ error: 'code is required' });
    const payload = consumeHandoffCode(code);
    if (!payload) return res.status(400).json({ error: 'This sign-in link has expired or was already used. Please sign in again.' });
    res.json(payload);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/masteradmin/deploy-notify ──────────────────────────────────────
// AIDA roadmap item 4a — a WhatsApp ping once a prod deploy finishes. Called
// by the GitHub Actions workflow itself (.github/workflows/main_og-track-
// backend.yml), not a logged-in admin — gated by a shared secret header
// (DEPLOY_NOTIFY_SECRET, set as both a server env var and a GitHub Actions
// secret) rather than a JWT, since CI has no human session to authenticate
// with. Reuses the existing sendWhatsAppMessage fan-out, same as every other
// proactive AIDA notification in this codebase.
router.post('/deploy-notify', async (req, res) => {
  try {
    if (!config.deployNotify.secret) return res.status(503).json({ error: 'Deploy notifications are not configured on this server (missing DEPLOY_NOTIFY_SECRET).' });
    const provided = req.headers['x-deploy-secret'] || '';
    const expected = config.deployNotify.secret;
    const match = provided.length === expected.length
      && crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
    if (!match) return res.status(401).json({ error: 'Invalid or missing deploy secret.' });

    const { version, summary } = req.body || {};
    if (!version || typeof version !== 'string') return res.status(400).json({ error: 'version is required' });

    const text = `🚀 AIDA update — ${version}${summary ? `: ${summary}` : ''}`;
    await Promise.all(config.whatsapp.allowedNumbers.map((n) => sendWhatsAppMessage(n, text)));
    res.json({ success: true, notified: config.whatsapp.allowedNumbers.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// A group admin only ever sees/touches their own group's companies — same
// shape as a tenant's own row-level scoping, just one level up. A super
// admin (or a token minted before groups existed) is unrestricted.
const isGroupAdmin = (req) => (req.admin.adminRole || 'super_admin') === 'group_admin';

// ── GET /api/masteradmin/companies ───────────────────────────────────────────
router.get('/companies', requireMasterAdmin, async (req, res) => {
  try {
    let query = coreDb('companies').orderBy('created_at', 'desc');
    if (isGroupAdmin(req)) query = query.where({ group_id: req.admin.groupId });
    const rows = await query;
    // attach latest provisioning status
    const logs = await coreDb('provisioning_log').orderBy('created_at', 'desc');
    const logMap = {};
    logs.forEach(l => { if (!logMap[l.company_id]) logMap[l.company_id] = l; });
    res.json(rows.map(r => ({
      ...r,
      enabled_modules: JSON.parse(r.enabled_modules || '[]'),
      lastProvisionStep: logMap[r.id]?.step || null,
      lastProvisionStatus: logMap[r.id]?.status || null,
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/masteradmin/companies — create + auto-provision ────────────────
router.post('/companies', requireMasterAdmin, async (req, res) => {
  try {
    const { name, slug, db_name, logo_url, primary_color, secondary_color,
            accent_color, enabled_modules, admin_name, admin_email, group_id } = req.body;
    if (!name || !slug || !db_name) {
      return res.status(400).json({ error: 'name, slug, and db_name are required' });
    }
    if (!admin_email) {
      return res.status(400).json({ error: 'admin_email is required — this becomes the company\'s first superadmin login, since a brand-new tenant has no one to approve the first registration otherwise.' });
    }
    // A group admin's new companies always land in their own group — group_id
    // in the body is only honored from a super admin (who may also leave it
    // out entirely; an ungrouped company is still valid, same as today).
    if (isGroupAdmin(req) && group_id && group_id !== req.admin.groupId) {
      return res.status(403).json({ error: 'You can only create companies in your own group.' });
    }
    const effectiveGroupId = isGroupAdmin(req) ? req.admin.groupId : (group_id || null);
    const cleanSlug = slug.toLowerCase().replace(/[^a-z0-9-]/g, '');
    const existing = await coreDb('companies').where({ slug: cleanSlug }).first();
    if (existing) return res.status(400).json({ error: `Slug "${cleanSlug}" already in use` });

    const modules = enabled_modules || [
      'dashboard','projects','sprints','bugs','sub_tickets',
      'attendance','history','messages','admin','roles'
    ];

    // Insert OGCore record first so we have the company id for the log
    await coreDb('companies').insert({
      name, slug: cleanSlug, db_name,
      group_id: effectiveGroupId,
      logo_url: logo_url || null,
      primary_color: primary_color || '#C0392B',
      secondary_color: secondary_color || null,
      accent_color: accent_color || null,
      enabled_modules: JSON.stringify(modules),
      status: 'active',
    });
    const company = await coreDb('companies').where({ slug: cleanSlug }).first();

    // Kick off provisioning (async — returns immediately, logs progress).
    // The seeded superadmin's temp password shows up in the provisioning log
    // (the existing "Log" button on each company row), not in this response,
    // since provisioning finishes after this request has already returned.
    provisionTenant(company, modules, { adminName: admin_name || 'Admin', adminEmail: admin_email }).catch(err => {
      console.error('[provisioning] background error for', cleanSlug, err.message);
    });

    res.json({
      ...company,
      enabled_modules: modules,
      provisioning: 'started',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PATCH /api/masteradmin/companies/:id ─────────────────────────────────────
router.patch('/companies/:id', requireMasterAdmin, async (req, res) => {
  try {
    const { invalidateCompanyCache } = require('../db/tenantConnections');
    const existing = await coreDb('companies').where({ id: req.params.id }).first();
    // A 404 either way a group admin can't reach this company, same as it
    // genuinely not existing — never reveal that a company in another group
    // exists.
    if (!existing || (isGroupAdmin(req) && existing.group_id !== req.admin.groupId)) {
      return res.status(404).json({ error: 'Company not found' });
    }
    const updates = { ...req.body, updated_at: new Date() };
    if (updates.enabled_modules) updates.enabled_modules = JSON.stringify(updates.enabled_modules);
    delete updates.lastProvisionStep; delete updates.lastProvisionStatus;
    if (isGroupAdmin(req)) delete updates.group_id; // can't move a company out of their own group
    await coreDb('companies').where({ id: req.params.id }).update(updates);
    invalidateCompanyCache(existing.slug);

    const row = await coreDb('companies').where({ id: req.params.id }).first();
    const newModules = JSON.parse(row.enabled_modules || '[]');

    // If modules changed, make sure the newly-checked ones actually have their
    // tables in THIS company's own database — checking the box alone only
    // updates the OGCore flag, it doesn't touch the tenant DB by itself.
    // Fire-and-forget, same pattern as initial creation; safe to re-run since
    // it skips objects that already exist.
    if (req.body.enabled_modules) {
      provisionModulesForExistingCompany(row, newModules).catch(err => {
        console.error('[provisioning] module re-provision failed for', row.slug, err.message);
      });
    }

    res.json({ ...row, enabled_modules: newModules });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/masteradmin/companies/:id/provision-modules ───
// Manual trigger to (re-)run schema scripts for whatever modules a company
// currently has enabled. Useful right after adding this new endpoint itself
// (for companies whose modules were already toggled before this existed),
// or any time you want to double-check a company's tables are up to date.
router.post('/companies/:id/provision-modules', requireMasterAdmin, async (req, res) => {
  try {
    const company = await coreDb('companies').where({ id: req.params.id }).first();
    if (!company || (isGroupAdmin(req) && company.group_id !== req.admin.groupId)) {
      return res.status(404).json({ error: 'Company not found' });
    }
    const modules = JSON.parse(company.enabled_modules || '[]');
    await provisionModulesForExistingCompany(company, modules);
    res.json({ success: true, message: 'Schema scripts re-checked — see the Log for details.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/masteradmin/companies/:id ────────────────────────────────────
router.delete('/companies/:id', requireMasterAdmin, async (req, res) => {
  try {
    const { invalidateCompanyCache } = require('../db/tenantConnections');
    const existing = await coreDb('companies').where({ id: req.params.id }).first();
    if (!existing || (isGroupAdmin(req) && existing.group_id !== req.admin.groupId)) {
      return res.status(404).json({ error: 'Not found' });
    }
    invalidateCompanyCache(existing.slug);
    await coreDb('provisioning_log').where({ company_id: req.params.id }).delete();
    await coreDb('companies').where({ id: req.params.id }).delete();
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/masteradmin/provisioning-log/:companyId ─────────────────────────
router.get('/provisioning-log/:companyId', requireMasterAdmin, async (req, res) => {
  try {
    if (isGroupAdmin(req)) {
      const company = await coreDb('companies').where({ id: req.params.companyId }).first();
      // This log can contain a seeded superadmin's temp password (see
      // POST /companies above) — never let a group admin read another
      // group's company's log just by knowing/guessing its id.
      if (!company || company.group_id !== req.admin.groupId) return res.status(404).json({ error: 'Company not found' });
    }
    const rows = await coreDb('provisioning_log')
      .where({ company_id: req.params.companyId })
      .orderBy('created_at', 'asc');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/masteradmin/upload-logo — upload a company logo PNG/JPEG/SVG ───
// Used from the New/Edit Company modal. Works even before a company row
// exists (create flow), so it can't depend on tenant resolution. Returns
// a URL to store in companies.logo_url.
router.post('/upload-logo', requireMasterAdmin, brandingUpload.single('logo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const ext = path.extname(req.file.originalname) || '.png';
    const blobName = 'logo-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + ext;
    const url = await uploadBuffer(req.file.buffer, blobName, req.file.mimetype);
    res.json({ url });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/masteradmin/pending-users — pending signups across EVERY company ───
// Each company has its own database (data isolation), so a signup for Cajo
// never touches OGTrack's own users table. This is the one place that's
// allowed to reach across all of them, since it authenticates as a
// platform-wide admin rather than a single company's user.
router.get('/pending-users', requireMasterAdmin, async (req, res) => {
  try {
    const { getTenantDbByName } = require('../db/tenantConnections');
    const companies = await coreDb('companies').where({ status: 'active' });
    const results = [];
    for (const company of companies) {
      try {
        const db = getTenantDbByName(company.db_name);
        const pending = await db('users').where({ status: 'pending' }).select('*');
        pending.forEach((u) => {
          const { password_hash, ...safe } = u;
          results.push({ ...safe, company_name: company.name, company_slug: company.slug });
        });
      } catch (e) {
        // A tenant DB that isn't provisioned yet (or has no users table) shouldn't
        // break the whole list — just skip it and keep going.
        console.warn(`[pending-users] skipped ${company.slug}:`, e.message);
      }
    }
    res.json(results);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PATCH /api/masteradmin/pending-users/:companySlug/:userId — approve/reject ───
// Body: { status: 'active' | 'rejected' }
router.patch('/pending-users/:companySlug/:userId', requireMasterAdmin, async (req, res) => {
  try {
    const { getTenantDbByName } = require('../db/tenantConnections');
    const { status } = req.body;
    if (!['active', 'rejected'].includes(status)) {
      return res.status(400).json({ error: "status must be 'active' or 'rejected'" });
    }
    const company = await coreDb('companies').where({ slug: req.params.companySlug }).first();
    if (!company) return res.status(404).json({ error: 'Company not found' });

    const db = getTenantDbByName(company.db_name);
    await db('users').where({ id: req.params.userId }).update({ status, updated_at: new Date() });
    const user = await db('users').where({ id: req.params.userId }).first();
    if (!user) return res.status(404).json({ error: 'User not found' });

    const { password_hash, ...safe } = user;
    // Same real-time event the tenant's own admin screen listens for, so
    // if their own superadmin has that page open too it updates live.
    if (req.io) req.io.to(company.slug).emit('user:updated', safe);
    res.json({ ...safe, company_name: company.name, company_slug: company.slug });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/masteradmin/admins — create a new super admin (platform-wide,
// same access as the one creating it). Super-admin-only: a group admin
// creates admins scoped to their own group instead, via
// POST /api/masteradmin/groups/:id/admins (routes/masteradminGroups.js).
router.post('/admins', requireSuperAdmin, async (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (!name || !email || !password) return res.status(400).json({ error: 'name, email, password required' });
    const existing = await coreDb('platform_admins').where({ email: email.toLowerCase() }).first();
    if (existing) return res.status(400).json({ error: 'Email already registered' });
    const password_hash = await hashPassword(password);
    await coreDb('platform_admins').insert({ name, email: email.toLowerCase(), password_hash, status: 'active', role: 'super_admin' });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/masteradmin/dashboard/summary — aggregated stats for the dashboard ───
// One call, everything the dashboard needs — company counts/growth/module
// adoption from OGCore directly, provisioning health from provisioning_log,
// and pending-approval counts via the same cross-tenant loop GET /pending-users
// already uses (just counting instead of returning full rows).
router.get('/dashboard/summary', requireMasterAdmin, async (req, res) => {
  try {
    const { getTenantDbByName } = require('../db/tenantConnections');

    const companies = await coreDb('companies');
    const companyCounts = { total: companies.length, active: 0, suspended: 0, other: 0 };
    const moduleAdoption = {};
    for (const c of companies) {
      if (c.status === 'active') companyCounts.active++;
      else if (c.status === 'suspended') companyCounts.suspended++;
      else companyCounts.other++;
      const modules = JSON.parse(c.enabled_modules || '[]');
      for (const m of modules) moduleAdoption[m] = (moduleAdoption[m] || 0) + 1;
    }

    // Growth: companies created per month, last 12 months (oldest first).
    const now = new Date();
    const months = [];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      months.push({ key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, count: 0 });
    }
    const monthIndex = new Map(months.map((m, i) => [m.key, i]));
    for (const c of companies) {
      const created = c.created_at instanceof Date ? c.created_at : new Date(c.created_at);
      const key = `${created.getFullYear()}-${String(created.getMonth() + 1).padStart(2, '0')}`;
      if (monthIndex.has(key)) months[monthIndex.get(key)].count++;
    }

    // Provisioning health, last 30 days.
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const recentLogs = await coreDb('provisioning_log').where('created_at', '>=', thirtyDaysAgo);
    const provisioningHealth = { success: 0, failed: 0, pending: 0 };
    for (const log of recentLogs) {
      if (log.status === 'success') provisioningHealth.success++;
      else if (log.status === 'failed') provisioningHealth.failed++;
      else provisioningHealth.pending++;
    }

    // Pending approvals across every active tenant — same loop GET /pending-users
    // uses, counting only (and how many of those arrived this month).
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    let pendingApprovalsCount = 0;
    let pendingApprovalsThisMonth = 0;
    for (const company of companies.filter((c) => c.status === 'active')) {
      try {
        const db = getTenantDbByName(company.db_name);
        const pending = await db('users').where({ status: 'pending' }).select('created_at');
        pendingApprovalsCount += pending.length;
        for (const u of pending) {
          const created = u.created_at instanceof Date ? u.created_at : new Date(u.created_at);
          if (created >= startOfMonth) pendingApprovalsThisMonth++;
        }
      } catch (e) {
        console.warn(`[dashboard/summary] skipped ${company.slug}:`, e.message);
      }
    }

    const newCompaniesThisMonth = companies.filter((c) => {
      const created = c.created_at instanceof Date ? c.created_at : new Date(c.created_at);
      return created >= startOfMonth;
    }).length;
    const provisioningFailuresThisMonth = recentLogs.filter((l) => {
      const created = l.created_at instanceof Date ? l.created_at : new Date(l.created_at);
      return l.status === 'failed' && created >= startOfMonth;
    }).length;

    res.json({
      companyCounts,
      moduleAdoption,
      growth: months,
      provisioningHealth,
      pendingApprovalsCount,
      thisMonth: {
        newCompanies: newCompaniesThisMonth,
        newPendingUsers: pendingApprovalsThisMonth,
        provisioningFailures: provisioningFailuresThisMonth,
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;