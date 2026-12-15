const express = require('express');
const jwt = require('jsonwebtoken');
const coreDb = require('../db/core');
const { hashPassword } = require('../utils/auth');

/**
 * Group management — the tier between the platform (super admin, sees every
 * company) and individual companies: a group (e.g. "OGP", "10Q") owns a set
 * of companies and has its own scoped admin(s), who can create/manage only
 * their own group's companies via the existing
 * GET/POST/PATCH/DELETE /api/masteradmin/companies routes (scoped there by
 * req.admin.adminRole/groupId — see routes/masteradmin.js). This file only
 * covers the groups themselves and creating group-scoped admins.
 *
 * Requires ogtrack-sql-schema/core/02_platform_groups.sql to have been run
 * against OGCore (dbo.groups, companies.group_id, platform_admins.role/group_id).
 *
 * Same requireMasterAdmin duplication as every sibling masteradmin*.js file
 * (routes/masteradminZoho.js, routes/masteradminAzureCosts.js) — a local copy
 * per file rather than a shared import, matching the existing convention.
 */

const router = express.Router();

function requireMasterAdmin(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'No token' });
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.role !== 'masteradmin') return res.status(403).json({ error: 'Forbidden' });
    req.admin = payload;
    next();
  } catch { res.status(401).json({ error: 'Invalid or expired token' }); }
}

// Only a platform-wide admin creates/edits groups and their admins — a group
// admin manages their own group's COMPANIES (via masteradmin.js), not the
// group itself. A token minted before groups existed has no adminRole, which
// is treated as super_admin (today's only kind of admin).
function requireSuperAdmin(req, res, next) {
  requireMasterAdmin(req, res, () => {
    if ((req.admin.adminRole || 'super_admin') !== 'super_admin') {
      return res.status(403).json({ error: 'Only a super admin can do this.' });
    }
    next();
  });
}

const isGroupAdmin = (req) => (req.admin.adminRole || 'super_admin') === 'group_admin';

// ── GET /api/masteradmin/groups/by-slug/:slug — PUBLIC branding lookup ────
// Same purpose/shape as GET /api/companies/by-slug/:slug (routes/companies.js):
// lets a group's own admin-portal login page show that group's name/logo/
// colors before anyone has signed in — e.g. domain.com/<group-slug>/admin.
// Only safe, non-sensitive branding fields — never id, status, or anything
// else from the row.
router.get('/by-slug/:slug', async (req, res) => {
  try {
    const slug = String(req.params.slug || '').toLowerCase();
    const group = await coreDb('groups').where({ slug }).first();
    if (!group) return res.status(404).json({ error: 'Unknown group' });
    if (group.status !== 'active') return res.status(403).json({ error: `Group is ${group.status}` });
    res.json({
      slug: group.slug,
      name: group.name,
      logo: group.logo_url || null,
      primaryColor: group.primary_color || null,
      secondaryColor: group.secondary_color || null,
      accentColor: group.accent_color || null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/masteradmin/groups ───────────────────────────────────────────
// Super admin: every group. Group admin: just their own (for displaying
// their own group's name/branding) — never the full list.
router.get('/', requireMasterAdmin, async (req, res) => {
  try {
    let query = coreDb('groups').orderBy('created_at', 'desc');
    if (isGroupAdmin(req)) query = query.where({ id: req.admin.groupId });
    const rows = await query;
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/masteradmin/groups — create a group ─────────────────────────
router.post('/', requireSuperAdmin, async (req, res) => {
  try {
    const { name, slug, logo_url, primary_color, secondary_color, accent_color } = req.body;
    if (!name || !slug) return res.status(400).json({ error: 'name and slug are required' });
    const cleanSlug = String(slug).toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (!cleanSlug) return res.status(400).json({ error: 'slug must contain at least one letter or number' });
    const existing = await coreDb('groups').where({ slug: cleanSlug }).first();
    if (existing) return res.status(400).json({ error: `Slug "${cleanSlug}" is already in use` });

    await coreDb('groups').insert({
      name, slug: cleanSlug,
      logo_url: logo_url || null,
      primary_color: primary_color || '#C0392B',
      secondary_color: secondary_color || null,
      accent_color: accent_color || null,
      status: 'active',
    });
    const row = await coreDb('groups').where({ slug: cleanSlug }).first();
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PATCH /api/masteradmin/groups/:id — edit branding/status ─────────────
router.patch('/:id', requireSuperAdmin, async (req, res) => {
  try {
    const existing = await coreDb('groups').where({ id: req.params.id }).first();
    if (!existing) return res.status(404).json({ error: 'Group not found' });
    const updates = { ...req.body, updated_at: new Date() };
    delete updates.id; delete updates.slug; // slug is immutable once in use by companies/admins
    await coreDb('groups').where({ id: req.params.id }).update(updates);
    const row = await coreDb('groups').where({ id: req.params.id }).first();
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/masteradmin/groups/:id/admins — create a group-scoped admin ──
// Mirrors POST /api/masteradmin/admins (which creates a super admin) —
// same shape, but the new platform_admins row is locked to this one group.
router.post('/:id/admins', requireSuperAdmin, async (req, res) => {
  try {
    const group = await coreDb('groups').where({ id: req.params.id }).first();
    if (!group) return res.status(404).json({ error: 'Group not found' });
    const { name, email, password } = req.body;
    if (!name || !email || !password) return res.status(400).json({ error: 'name, email, password required' });
    const existing = await coreDb('platform_admins').where({ email: email.toLowerCase() }).first();
    if (existing) return res.status(400).json({ error: 'Email already registered' });
    const password_hash = await hashPassword(password);
    await coreDb('platform_admins').insert({
      name, email: email.toLowerCase(), password_hash, status: 'active',
      role: 'group_admin', group_id: group.id,
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/masteradmin/groups/:id/admins — list a group's admins ───────
router.get('/:id/admins', requireSuperAdmin, async (req, res) => {
  try {
    const rows = await coreDb('platform_admins').where({ group_id: req.params.id })
      .select('id', 'name', 'email', 'status', 'created_at');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
