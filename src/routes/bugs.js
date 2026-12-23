const express = require('express');
const crypto = require('crypto');
const path = require('path');
const multer = require('multer');
const { nextCounter, formatCode } = require('../utils/counters');
const { uploadBuffer, downloadBuffer, ensurePrivateContainer, deleteBlob } = require('../utils/blobStorage');
const { verifyToken } = require('../utils/auth');

const router = express.Router();

// ── Bug attachments (dbo.bug_attachments, sql/patch_bug_attachments.sql) ──────
// Files live in a PRIVATE blob container (no public URL) and are only served
// through GET /:id/attachments/:attId/download to a logged-in user of this
// company. Blob name: <company slug>/bugs/<bug id>/<random id>-<safe name>.
const BUG_ATTACHMENTS_CONTAINER = process.env.AZURE_STORAGE_BUG_ATTACHMENTS_CONTAINER || 'bug-attachments';
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS_PER_BUG = 10;
const ATTACHMENT_ADMIN_ROLES = new Set(['masteradmin', 'superadmin', 'manager']); // may view/upload/delete any attachment
// Built-in roles whose sidebar has "All Bugs" (every bug), as in the frontend's role menus.
const ALL_BUGS_ROLES = new Set(['masteradmin', 'superadmin', 'manager', 'tester']);
// Allowed extensions -> the content type they are served with (never the
// client's own claim, so e.g. an HTML file can't be served as a page).
const ATTACHMENT_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  pdf: 'application/pdf', txt: 'text/plain', log: 'text/plain', csv: 'text/csv',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', doc: 'application/msword',
  zip: 'application/zip', mp4: 'video/mp4', webm: 'video/webm',
};
const ALLOWED_EXTENSIONS_TEXT = 'png, jpg, jpeg, gif, webp, pdf, txt, log, csv, xlsx, xls, docx, doc, zip, mp4, webm';
const extOf = (name) => path.extname(String(name || '')).slice(1).toLowerCase();
// Shown inline in the browser; everything else downloads.
const isInlineType = (ext) => ['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf'].includes(ext);
const safeFileName = (name) => (String(name || 'file').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(-100) || 'file');

const attachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_ATTACHMENT_BYTES, files: MAX_ATTACHMENTS_PER_BUG },
});
// Runs multer for field "files" (one or more) and turns its limit errors into clear 400s.
function parseAttachmentUpload(req, res, next) {
  attachmentUpload.array('files', MAX_ATTACHMENTS_PER_BUG)(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: `Each file must be 10 MB or smaller.`, code: 'FILE_TOO_LARGE' });
    if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
      return res.status(400).json({ error: `Upload at most ${MAX_ATTACHMENTS_PER_BUG} files at a time, in the "files" field.`, code: 'TOO_MANY_FILES' });
    }
    return res.status(400).json({ error: err.message });
  });
}

// The logged-in user (id, name, role) from the Bearer token — the same check
// requireAuth makes, plus: the token must be for this company and the user
// must exist here. 401 otherwise. Only the attachment endpoints require it.
// { user } or { status, error }. `noTokenMessage` is the 401 text when no token was sent.
async function resolveBugUser(req, noTokenMessage) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return { status: 401, error: noTokenMessage };
  let payload;
  try { payload = verifyToken(token); } catch { return { status: 401, error: 'Invalid or expired token' }; }
  if (!payload.userId || (payload.slug && payload.slug !== req.company?.slug)) return { status: 401, error: 'This login is not for this company.' };
  const user = await req.db('users').where({ id: payload.userId }).first();
  if (!user) return { status: 401, error: 'User not found for this company.' };
  return { user: { id: user.id, name: user.name, role: user.role || payload.role } };
}
async function requireBugUser(req, res, next) {
  try {
    const r = await resolveBugUser(req, 'Please log in to view or change bug attachments.');
    if (r.error) return res.status(r.status).json({ error: r.error });
    req.bugUser = r.user;
    next();
  } catch (e) { res.status(500).json({ error: e.message }); }
}

// dbo.bug_attachments exists on this tenant (cached once it does).
const attachmentsTableByCompany = new Map();
async function hasAttachmentsTable(req) {
  const key = req.company?.slug;
  if (attachmentsTableByCompany.get(key)) return true;
  const exists = await req.db.schema.hasTable('bug_attachments');
  if (exists) attachmentsTableByCompany.set(key, true);
  return exists;
}
const ATTACHMENTS_TABLE_MISSING = 'Bug attachments are not set up for this company yet — run sql/patch_bug_attachments.sql on its database.';

// ── Who may do what with a bug's attachments ─────────────────────────────────
// The same rule the app uses to show a bug (frontend role menus + viewBug):
//   view/download — roles that see "All Bugs" (superadmin, masteradmin, manager,
//                   tester, or a custom role with the "bugs" permission), the
//                   bug's reporter or assignee, or one of the bug's project's
//                   developers / testers / managers (projects.extra_json, by name);
//   upload        — the reporter, the assignee, or an admin;
//   delete        — the uploader or an admin (checked in the DELETE route).
// People are stored by NAME on bugs and projects, so names are compared
// trimmed and ignoring case.
const sameName = (a, b) => !!a && !!b && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
// The project's member name lists from projects.extra_json ({} when none).
async function projectMembers(req, projectId) {
  if (!projectId) return {};
  const project = await req.db('projects').where({ id: projectId }).first();
  let extra = {};
  try { extra = project && project.extra_json ? JSON.parse(project.extra_json) : {}; } catch { extra = {}; }
  const list = (k) => (Array.isArray(extra[k]) ? extra[k] : []);
  return { developers: list('developers'), testers: list('testers'), managers: list('managers') };
}
async function bugAccessFor(req, bug) {
  const user = req.bugUser;
  const isAdmin = ATTACHMENT_ADMIN_ROLES.has(user.role);
  const isReporter = sameName(bug.reporter, user.name);
  const isAssignee = sameName(bug.assignee, user.name);
  let canView = isAdmin || isReporter || isAssignee || ALL_BUGS_ROLES.has(user.role);
  if (!canView && bug.project_id) {
    const m = await projectMembers(req, bug.project_id);
    canView = [...m.developers, ...m.testers, ...m.managers].some((n) => sameName(n, user.name));
  }
  if (!canView && user.role) {
    // A custom role (users.role holds its name) that has the "All Bugs" permission.
    const custom = await req.db('custom_roles').where({ name: user.role }).first().catch(() => null);
    let perms = [];
    try { perms = custom ? JSON.parse(custom.permissions || '[]') : []; } catch { perms = []; }
    canView = Array.isArray(perms) && perms.includes('bugs');
  }
  return { isAdmin, isReporter, isAssignee, canView, canUpload: isAdmin || isReporter || isAssignee };
}
const ACCESS_DENIED = {
  view: "You don't have access to this bug's attachments — only its reporter, its assignee, the project's members and admins can open them.",
  upload: 'Only the bug\'s reporter, its assignee or an admin can add attachments.',
};
// Loads the bug (404 / 503 handled) and checks `need` ('view' | 'upload')
// for the logged-in user — before any upload is read. 403 when not allowed.
function bugAttachmentAccess(need) {
  return async (req, res, next) => {
    try {
      if (!(await hasAttachmentsTable(req))) return res.status(503).json({ error: ATTACHMENTS_TABLE_MISSING });
      const bug = await req.db('bugs').where({ id: req.params.id }).first();
      if (!bug) return res.status(404).json({ error: 'Bug not found' });
      const access = await bugAccessFor(req, bug);
      if (!access[need === 'upload' ? 'canUpload' : 'canView']) {
        return res.status(403).json({ error: ACCESS_DENIED[need], code: 'ATTACHMENT_ACCESS_DENIED' });
      }
      req.bugRow = bug;
      req.bugAccess = access;
      next();
    } catch (e) { res.status(500).json({ error: e.message }); }
  };
}

let containerReady = false;
async function ensureAttachmentContainer() {
  if (containerReady) return;
  await ensurePrivateContainer(BUG_ATTACHMENTS_CONTAINER);
  containerReady = true;
}

const mapAttachment = (req, bugId) => (a) => ({
  id: a.id, fileName: a.file_name, contentType: a.content_type, sizeBytes: Number(a.size_bytes),
  uploadedBy: a.uploaded_by, createdAt: a.created_at instanceof Date ? a.created_at.toISOString() : a.created_at,
  downloadUrl: `/api/${req.company.slug}/bugs/${encodeURIComponent(bugId)}/attachments/${encodeURIComponent(a.id)}/download`,
});
async function attachmentsForBug(req, bugId) {
  if (!(await hasAttachmentsTable(req))) return [];
  const rows = await req.db('bug_attachments').where({ bug_id: bugId }).orderBy('created_at', 'asc');
  return rows.map(mapAttachment(req, bugId));
}
// Map(bugId -> count) in one grouped query (empty when the table isn't there
// yet), for every bug or just `bugIds`.
async function attachmentCounts(req, bugIds = null) {
  if (!(await hasAttachmentsTable(req))) return new Map();
  if (bugIds && !bugIds.length) return new Map();
  let q = req.db('bug_attachments').select('bug_id').count({ n: '*' }).groupBy('bug_id');
  if (bugIds) q = q.whereIn('bug_id', bugIds);
  const rows = await q;
  return new Map(rows.map((r) => [r.bug_id, Number(r.n)]));
}

// Appends one entry to the bug's audit_trail JSON (re-read inside the
// caller's transaction, so nobody else's entry is overwritten).
async function appendAudit(db, bug, who, action) {
  const current = await db('bugs').where({ id: bug.id }).first();
  const trail = JSON.parse((current || bug).audit_trail || '[]');
  trail.push({ who, action, when: new Date().toISOString(), note: '' });
  await db('bugs').where({ id: bug.id }).update({ audit_trail: JSON.stringify(trail), updated_at: new Date() });
}

const CLOSED_STATUSES = new Set(['Resolved', 'Fixed', 'Closed', "Won't Fix", 'Wont Fix', 'Not a Bug', 'Expected Behavior', 'NAB']);
const ALLOWED_FOUND_BY = new Set(['Automation', 'Manual']);

// ── Sub-bugs (dbo.bugs.parent_bug_id, sql/patch_bugs_parent_bug_id.sql) ───────
// A sub-bug is a normal bug linked to the bug it was found in. One level only:
// a sub-bug can't have sub-bugs. Every CLOSED_STATUSES value counts as done.
const parentColumnByCompany = new Map();
async function hasParentColumn(req) {
  const key = req.company?.slug;
  if (parentColumnByCompany.get(key)) return true;
  const exists = await req.db.schema.hasColumn('bugs', 'parent_bug_id');
  if (exists) parentColumnByCompany.set(key, true);
  return exists;
}
const PARENT_COLUMN_MISSING = 'Sub-bugs are not set up for this company yet — run sql/patch_bugs_parent_bug_id.sql on its database.';
const SUB_BUG_ACCESS_DENIED = "Only the parent bug's reporter, its assignee, the project's testers and admins can add or move sub-bugs.";
const NO_SUB_SUB_BUGS = "Sub-bugs can't have sub-bugs";
const isOpenStatus = (s) => !CLOSED_STATUSES.has(s);

// May `user` add a sub-bug to `parent` (or move one onto / off it)? The
// parent's reporter or assignee, a tester (role, or named in the project's
// testers), or an admin.
async function canManageSubBugs(req, user, parent) {
  if (ATTACHMENT_ADMIN_ROLES.has(user.role) || user.role === 'tester') return true;
  if (sameName(parent.reporter, user.name) || sameName(parent.assignee, user.name)) return true;
  const m = await projectMembers(req, parent.project_id);
  return m.testers ? m.testers.some((n) => sameName(n, user.name)) : false;
}

// Checks `parentId` as the new parent of bug `child` (null while creating).
// Returns { parent } or { status, error, code }.
async function checkNewParent(req, parentId, child, projectId) {
  const parent = await req.db('bugs').where({ id: parentId }).first();
  if (!parent) return { status: 400, error: `Parent bug ${parentId} not found.`, code: 'PARENT_NOT_FOUND' };
  if (child && parent.id === child.id) return { status: 400, error: "A bug can't be its own sub-bug.", code: 'PARENT_IS_SELF' };
  if (parent.parent_bug_id) return { status: 400, error: NO_SUB_SUB_BUGS, code: 'NO_SUB_SUB_BUGS' };
  if (child && await req.db('bugs').where({ parent_bug_id: child.id }).first()) {
    return { status: 400, error: NO_SUB_SUB_BUGS, code: 'NO_SUB_SUB_BUGS' }; // it has sub-bugs of its own
  }
  if ((projectId || null) !== (parent.project_id || null)) {
    return { status: 400, error: 'A sub-bug must be in the same project as its parent.', code: 'PARENT_OTHER_PROJECT' };
  }
  return { parent };
}

// subBugs (summary rows) and subBugCounts for one bug; {} when the column isn't there.
async function subBugsOf(req, bugId) {
  if (!(await hasParentColumn(req))) return {};
  const rows = await req.db('bugs').where({ parent_bug_id: bugId }).orderBy('created_at', 'asc');
  const counts = await attachmentCounts(req, rows.map((r) => r.id));
  return {
    subBugs: rows.map((r) => ({
      id: r.id, title: r.title, status: r.status, assignee: r.assignee, reporter: r.reporter,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
      attachmentCount: counts.get(r.id) || 0,
    })),
    subBugCounts: { total: rows.length, open: rows.filter((r) => isOpenStatus(r.status)).length },
  };
}

// The full bug as GET /:id returns it: attachments + sub-bugs.
async function fullBug(req, bugId) {
  const row = await req.db('bugs').where({ id: bugId }).first();
  if (!row) return null;
  const attachments = await attachmentsForBug(req, bugId);
  return { ...rowToBug(row), attachments, attachmentCount: attachments.length, ...(await subBugsOf(req, bugId)) };
}
// Re-sends a parent bug (its sub-bug list/counts changed) to everyone.
async function broadcastBug(req, bugId) {
  if (!bugId) return;
  const bug = await fullBug(req, bugId);
  if (bug) req.io.to(req.company.slug).emit('bug:updated', bug);
}

// Rehydrate a DB row into the shape the frontend expects (parse JSON columns).
function rowToBug(row) {
  if (!row) return row;
  return {
    projectId: row.project_id,
    projectName: row.project_name,
    sprintId: row.sprint_id || null,
    fixSummary: row.fix_summary,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : (row.created_at || null),
    parentBugId: row.parent_bug_id || null,
    ...row,
    furtherChanges: JSON.parse(row.further_changes || '[]'),
    audit: JSON.parse(row.audit_trail || '[]'),
    extra: row.extra_json ? JSON.parse(row.extra_json) : {},
  };
}

// GET /api/:slug/bugs/counts
router.get('/counts', async (req, res) => {
  try {
    const rows = await req.db('bugs').select('project_id', 'status');
    const counts = {};
    for (const r of rows) {
      if (!r.project_id) continue;
      if (!counts[r.project_id]) counts[r.project_id] = { total: 0, open: 0 };
      counts[r.project_id].total++;
      if (!CLOSED_STATUSES.has(r.status)) counts[r.project_id].open++;
    }
    res.json(counts);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/:slug/bugs?projectId=...
router.get('/', async (req, res) => {
  try {
    let q = req.db('bugs').orderBy('created_at', 'desc');
    if (req.query.projectId) q = q.where('project_id', req.query.projectId);
    const rows = await q;
    const counts = await attachmentCounts(req); // one grouped query for the whole list
    // Sub-bug counts per parent, from the rows already loaded (a sub-bug is
    // always in its parent's project, so a project filter keeps them together).
    const subCounts = new Map();
    for (const r of rows) {
      if (!r.parent_bug_id) continue;
      const c = subCounts.get(r.parent_bug_id) || { total: 0, open: 0 };
      c.total++;
      if (isOpenStatus(r.status)) c.open++;
      subCounts.set(r.parent_bug_id, c);
    }
    res.json(rows.map((r) => ({
      ...rowToBug(r), attachmentCount: counts.get(r.id) || 0,
      subBugCounts: subCounts.get(r.id) || { total: 0, open: 0 },
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/:slug/bugs/:id — one bug with its attachment list (file contents
// still need a login, via the download endpoint) and its sub-bugs.
router.get('/:id', async (req, res) => {
  try {
    const bug = await fullBug(req, req.params.id);
    if (!bug) return res.status(404).json({ error: 'Bug not found' });
    res.json(bug);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/:slug/bugs
router.post('/', async (req, res) => {
  try {
    const body = { ...req.body };
    const silent = body._silent === true;
    delete body._silent;
    delete body.companyId; // legacy field from old multi-tenant model — no longer used

    if (!ALLOWED_FOUND_BY.has(body.foundBy)) {
      // Excel-imported bugs (_silent) predate this field and don't collect it per row —
      // default rather than reject so bulk import doesn't start failing every row.
      if (silent) body.foundBy = 'Manual';
      else return res.status(400).json({ error: 'foundBy is required and must be "Automation" or "Manual"' });
    }

    // Frontend sends 'default' (or nothing) when no real project is selected.
    // project_id is a FK to projects(id), so coerce anything non-existent to NULL.
    let projectId = body.projectId || null;
    if (projectId === 'default') projectId = null;
    let projectName = body.projectName || null;

    // Sub-bug: needs a login; project and (if none given) assignee come from the parent.
    let parent = null;
    let subBugAuthor = null;
    const parentBugId = typeof body.parentBugId === 'string' ? body.parentBugId.trim() : body.parentBugId;
    if (parentBugId) {
      if (!(await hasParentColumn(req))) return res.status(503).json({ error: PARENT_COLUMN_MISSING });
      const who = await resolveBugUser(req, 'Please log in to add a sub-bug.');
      if (who.error) return res.status(who.status).json({ error: who.error });
      const found = await req.db('bugs').where({ id: parentBugId }).first();
      if (!found) return res.status(400).json({ error: `Parent bug ${parentBugId} not found.`, code: 'PARENT_NOT_FOUND' });
      if (!projectId) projectId = found.project_id || null;
      const check = await checkNewParent(req, parentBugId, null, projectId);
      if (check.error) return res.status(check.status).json({ error: check.error, code: check.code });
      if (!(await canManageSubBugs(req, who.user, check.parent))) {
        return res.status(403).json({ error: SUB_BUG_ACCESS_DENIED, code: 'SUB_BUG_ACCESS_DENIED' });
      }
      parent = check.parent;
      subBugAuthor = who.user.name;
      if (!body.projectId || body.projectId === 'default') projectName = parent.project_name || projectName;
      if (!body.assignee) body.assignee = parent.assignee || null;
    }

    let shortCode = 'BUG';
    if (projectId) {
      const project = await req.db('projects').where({ id: projectId }).first();
      if (project) { shortCode = project.short_code || 'BUG'; projectName = projectName || project.name; }
      else { projectId = null; } // referenced project doesn't exist -> avoid FK violation
    }

    const num = await nextCounter(req.db, 'counter_' + shortCode);
    const bugId = formatCode(shortCode, num, 3);
    const now = new Date();

    // Pull known fields out; everything else goes to extra_json.
    const { title, description, reporter, assignee, status, projectName: _pn, projectId: _pid, parentBugId: _parent, ...rest } = body;

    const bug = {
      id: bugId,
      project_id: projectId,
      project_name: projectName,
      title,
      description: description || null,
      reporter: reporter || null,
      assignee: assignee || null,
      status: status || 'Open',
      fix_summary: '',
      further_changes: '[]',
      audit_trail: JSON.stringify([
        { who: reporter, action: silent ? 'Bug imported from Excel' : 'Bug raised', when: now.toISOString(), note: '' },
        ...(parent ? [{ who: subBugAuthor, action: `Created as sub-bug of ${parent.id}`, when: now.toISOString(), note: '' }] : []),
      ]),
      created_at: now,
      extra_json: Object.keys(rest).length ? JSON.stringify(rest) : null,
      ...(parent ? { parent_bug_id: parent.id } : {}),
    };
    if (parent) {
      await req.db.transaction(async (trx) => {
        await trx('bugs').insert(bug);
        await appendAudit(trx, parent, subBugAuthor, `Sub-bug ${bugId} added by ${subBugAuthor}`);
      });
    } else {
      await req.db('bugs').insert(bug);
    }

    const saved = rowToBug(await req.db('bugs').where({ id: bugId }).first());
    const pname = projectName ? `[${projectName}] ` : '';
    if (!silent) {
      const what = parent ? `New sub-bug of ${parent.id}` : 'New bug';
      const notif = { icon: '🐛', bugId, time: now.toISOString(), read: false, msg: `${pname}${what}: "${saved.title}" [${bugId}]` };
      req.io.to(req.company.slug).emit('notification', { to: 'developer', ...notif });
      req.io.to(req.company.slug).emit('notification', { to: 'manager', ...notif, icon: '📋' });
    }
    // files are added right after, via /attachments
    const created = { ...saved, attachments: [], attachmentCount: 0, ...(await subBugsOf(req, bugId)) };
    req.io.to(req.company.slug).emit('bug:created', created);
    if (parent) await broadcastBug(req, parent.id); // its sub-bug list and counts changed
    res.json(created);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /api/:slug/bugs/:id
router.patch('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const body = { ...req.body };
    const src = body._source; delete body._source;
    const fc = body._furtherChange; delete body._furtherChange;
    const retested = body._retested; delete body._retested;
    const force = body.force === true; delete body.force;

    const existing = await req.db('bugs').where({ id }).first();
    if (!existing) return res.status(404).json({ error: 'Bug not found' });

    // Closing a bug that still has open sub-bugs: 400, unless an admin sends force: true.
    let forcedOpenSubBugs = 0;
    let forcedBy = null;
    if (body.status !== undefined && CLOSED_STATUSES.has(body.status) && body.status !== existing.status
        && await hasParentColumn(req)) {
      const open = (await req.db('bugs').where({ parent_bug_id: id }).select('status')).filter((r) => isOpenStatus(r.status)).length;
      if (open > 0) {
        if (!force) {
          return res.status(400).json({ error: `This bug has ${open} open sub-bug(s). Resolve them first.`, code: 'OPEN_SUB_BUGS', openSubBugs: open });
        }
        const who = await resolveBugUser(req, 'Please log in as an admin to close a bug that has open sub-bugs.');
        if (who.error) return res.status(who.status).json({ error: who.error });
        if (!ATTACHMENT_ADMIN_ROLES.has(who.user.role)) {
          return res.status(403).json({ error: 'Only an admin can close a bug that still has open sub-bugs.', code: 'FORCE_NOT_ALLOWED', openSubBugs: open });
        }
        forcedOpenSubBugs = open;
        forcedBy = who.user.name;
      }
    }

    // Move under another parent ("parentBugId": "PRJ-009") or make top-level ("parentBugId": null).
    let move = null; // { from, to, by }
    if (body.parentBugId !== undefined) {
      const target = typeof body.parentBugId === 'string' ? (body.parentBugId.trim() || null) : (body.parentBugId || null);
      const current = existing.parent_bug_id || null;
      if (target !== current) {
        if (!(await hasParentColumn(req))) return res.status(503).json({ error: PARENT_COLUMN_MISSING });
        const who = await resolveBugUser(req, 'Please log in to move a sub-bug.');
        if (who.error) return res.status(who.status).json({ error: who.error });
        let newParent = null;
        if (target) {
          const check = await checkNewParent(req, target, existing, existing.project_id);
          if (check.error) return res.status(check.status).json({ error: check.error, code: check.code });
          newParent = check.parent;
        }
        const oldParent = current ? await req.db('bugs').where({ id: current }).first() : null;
        for (const p of [oldParent, newParent]) {
          if (p && !(await canManageSubBugs(req, who.user, p))) {
            return res.status(403).json({ error: SUB_BUG_ACCESS_DENIED, code: 'SUB_BUG_ACCESS_DENIED' });
          }
        }
        // Making it top-level with the old parent gone: any tester/admin may.
        if (!oldParent && !newParent && !(await canManageSubBugs(req, who.user, existing))) {
          return res.status(403).json({ error: SUB_BUG_ACCESS_DENIED, code: 'SUB_BUG_ACCESS_DENIED' });
        }
        move = { from: oldParent, fromId: current, to: newParent, by: who.user.name };
      }
    }

    const updates = { updated_at: new Date() };
    if (move) updates.parent_bug_id = move.to ? move.to.id : null;
    if (body.status !== undefined) updates.status = body.status;
    if (body.assignee !== undefined) updates.assignee = body.assignee;
    if (body.fixSummary !== undefined) updates.fix_summary = body.fixSummary;
    if (body.title !== undefined) updates.title = body.title;
    if (body.sprintId !== undefined) updates.sprint_id = body.sprintId;
    if (body.description !== undefined) updates.description = body.description;

    if ((updates.status === 'Resolved' || updates.status === 'Fixed') && !existing.resolved_at) updates.resolved_at = new Date();
    if (retested) updates.retested_at = new Date();

    // Append a further-change note to the JSON log if provided.
    if (fc) {
      const arr = JSON.parse(existing.further_changes || '[]');
      arr.push({ note: fc, when: new Date().toISOString() });
      updates.further_changes = JSON.stringify(arr);
    }

    if (move || forcedOpenSubBugs) {
      await req.db.transaction(async (trx) => {
        await trx('bugs').where({ id }).update(updates);
        if (forcedOpenSubBugs) {
          await appendAudit(trx, existing, forcedBy, `Closed as "${updates.status}" with ${forcedOpenSubBugs} open sub-bug(s) by ${forcedBy}`);
        }
        if (move) {
          if (move.from) await appendAudit(trx, move.from, move.by, `Sub-bug ${id} removed by ${move.by}`);
          if (move.to) await appendAudit(trx, move.to, move.by, `Sub-bug ${id} added by ${move.by}`);
          await appendAudit(trx, existing, move.by, move.to
            ? (move.fromId ? `Moved from sub-bug of ${move.fromId} to sub-bug of ${move.to.id}` : `Made a sub-bug of ${move.to.id}`)
            : `Unlinked from ${move.fromId} — now a top-level bug`);
        }
      });
    } else {
      await req.db('bugs').where({ id }).update(updates);
    }
    const bug = rowToBug(await req.db('bugs').where({ id }).first());

    const base = { bugId: id, time: new Date().toISOString(), read: false };
    const pname = bug.project_name ? `[${bug.project_name}] ` : '';
    const emit = (payload) => req.io.to(req.company.slug).emit('notification', payload);
    if (updates.status === 'Fixed') {
      emit({ ...base, to: 'tester', icon: '✅', msg: `${pname}Bug ${id} fixed — please retest: "${bug.title}"` });
      emit({ ...base, to: 'manager', icon: '✅', msg: `${pname}"${bug.title}" marked fixed` });
    }
    if (updates.status === 'Open' && src === 'retest') {
      emit({ ...base, to: 'developer', icon: '🔄', msg: `${pname}Bug ${id} failed retest — reopened` });
      emit({ ...base, to: 'manager', icon: '🔄', msg: `${pname}"${bug.title}" reopened` });
    }
    if (updates.status === 'Closed') {
      emit({ ...base, to: 'developer', icon: '🎉', msg: `${pname}Bug ${id} verified & closed` });
      emit({ ...base, to: 'manager', icon: '🎉', msg: `${pname}"${bug.title}" closed` });
    }
    if (fc) {
      emit({ ...base, to: 'tester', icon: '📝', msg: `${pname}Dev noted a change on ${id}: "${fc}"` });
      emit({ ...base, to: 'manager', icon: '📝', msg: `${pname}Further change on "${bug.title}"` });
    }
    // The broadcast must carry the attachments too: the frontend replaces its
    // copy of the bug with this event, so without them every status change
    // (e.g. the assigned developer's "Start working" / "Resolve") wiped the
    // bug's attachment count from everyone's list.
    const attachments = await attachmentsForBug(req, id);
    const full = { ...bug, attachments, attachmentCount: attachments.length, ...(await subBugsOf(req, id)) };
    req.io.to(req.company.slug).emit('bug:updated', full);
    // Parents whose sub-bug list/counts changed (moved, or this sub-bug's status changed).
    const parentsToRefresh = new Set();
    if (move) { if (move.fromId) parentsToRefresh.add(move.fromId); if (move.to) parentsToRefresh.add(move.to.id); }
    else if (existing.parent_bug_id && updates.status !== undefined && updates.status !== existing.status) parentsToRefresh.add(existing.parent_bug_id);
    for (const parentId of parentsToRefresh) await broadcastBug(req, parentId);
    res.json(full);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/:slug/bugs/:id
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await req.db('bugs').where({ id }).first();
    if (!existing) return res.status(404).json({ error: 'Not found' });
    const silentDelete = req.query.silent === 'true';

    // A parent can't be deleted while it has sub-bugs (they'd lose their link).
    const hasParents = await hasParentColumn(req);
    if (hasParents) {
      const subBugCount = (await req.db('bugs').where({ parent_bug_id: id }).select('id')).length;
      if (subBugCount > 0) {
        return res.status(400).json({ error: 'Delete or move its sub-bugs first', code: 'HAS_SUB_BUGS', subBugCount });
      }
    }
    const parentId = hasParents ? existing.parent_bug_id || null : null;

    // Its attachments go too: rows with the bug (one transaction), then the
    // files themselves (best effort — a leftover file is only logged).
    const attachments = (await hasAttachmentsTable(req)) ? await req.db('bug_attachments').where({ bug_id: id }) : [];
    await req.db.transaction(async (trx) => {
      if (attachments.length) await trx('bug_attachments').where({ bug_id: id }).delete();
      await trx('bugs').where({ id }).delete();
      if (parentId) {
        const parent = await trx('bugs').where({ id: parentId }).first();
        if (parent) await appendAudit(trx, parent, existing.reporter, `Sub-bug ${id} deleted`);
      }
    });
    for (const a of attachments) {
      try { await deleteBlob(a.blob_name, BUG_ATTACHMENTS_CONTAINER); }
      catch (e) { console.error(`[bugs] could not delete attachment file ${a.blob_name} of deleted bug ${id}: ${e.message}`); }
    }
    req.io.to(req.company.slug).emit('bug:deleted', { id });
    if (parentId) await broadcastBug(req, parentId); // its sub-bug list and counts changed

    if (!silentDelete) {
      const pname = existing.project_name ? `[${existing.project_name}] ` : '';
      const msg = `${pname}${id} "${existing.title}" deleted by ${existing.reporter}`;
      for (const to of ['manager', 'developer', 'tester']) {
        req.io.to(req.company.slug).emit('notification', { icon: '🗑', time: new Date().toISOString(), read: false, to, msg });
      }
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Attachment endpoints (all need a login for this company) ──────────────────

// POST /api/:slug/bugs/:id/attachments — multipart/form-data, field "files"
// (one or more). Max 10 MB per file, 10 files per bug in total.
// Who: the reporter, the assignee or an admin (checked before the files are read).
router.post('/:id/attachments', requireBugUser, bugAttachmentAccess('upload'), parseAttachmentUpload, async (req, res) => {
  try {
    const bug = req.bugRow;
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'Choose at least one file to attach (form field "files").', code: 'NO_FILES' });
    const bad = files.filter((f) => !ATTACHMENT_TYPES[extOf(f.originalname)]);
    if (bad.length) {
      return res.status(400).json({
        error: `${bad.map((f) => f.originalname).join(', ')}: this file type isn't allowed. Allowed: ${ALLOWED_EXTENSIONS_TEXT}.`,
        code: 'FILE_TYPE_NOT_ALLOWED',
      });
    }
    const empty = files.filter((f) => !f.size);
    if (empty.length) return res.status(400).json({ error: `${empty.map((f) => f.originalname).join(', ')} is empty.`, code: 'EMPTY_FILE' });
    const existing = Number((await req.db('bug_attachments').where({ bug_id: bug.id }).count({ n: '*' }).first())?.n || 0);
    if (existing + files.length > MAX_ATTACHMENTS_PER_BUG) {
      return res.status(400).json({
        error: `A bug can have at most ${MAX_ATTACHMENTS_PER_BUG} attachments — it has ${existing}, so you can add ${Math.max(0, MAX_ATTACHMENTS_PER_BUG - existing)} more.`,
        code: 'TOO_MANY_FILES',
      });
    }

    // Upload the files, then record them; if anything fails, remove what was uploaded.
    await ensureAttachmentContainer();
    const uploaded = [];
    try {
      for (const f of files) {
        const ext = extOf(f.originalname);
        const id = 'batt_' + Date.now() + crypto.randomBytes(4).toString('hex');
        const blobName = `${req.company.slug}/bugs/${bug.id}/${crypto.randomBytes(8).toString('hex')}-${safeFileName(f.originalname)}`;
        await uploadBuffer(f.buffer, blobName, ATTACHMENT_TYPES[ext], BUG_ATTACHMENTS_CONTAINER);
        uploaded.push({
          id, bug_id: bug.id, file_name: String(f.originalname).slice(0, 300), content_type: ATTACHMENT_TYPES[ext],
          size_bytes: f.size, blob_name: blobName, uploaded_by: req.bugUser.name,
        });
      }
      await req.db.transaction(async (trx) => {
        for (const row of uploaded) await trx('bug_attachments').insert(row);
        const names = uploaded.map((u) => u.file_name);
        await appendAudit(trx, bug, req.bugUser.name, `Attached ${names.join(', ')}`);
      });
    } catch (e) {
      for (const u of uploaded) await deleteBlob(u.blob_name, BUG_ATTACHMENTS_CONTAINER).catch(() => {});
      throw e;
    }

    console.info(`[bugs] ${req.bugUser.name} (${req.bugUser.id}) attached ${uploaded.length} file(s) to ${bug.id} company=${req.company.slug}`);
    const saved = rowToBug(await req.db('bugs').where({ id: bug.id }).first());
    const attachments = await attachmentsForBug(req, bug.id);
    req.io.to(req.company.slug).emit('bug:updated', { ...saved, attachments, attachmentCount: attachments.length });
    res.json({ added: attachments.filter((a) => uploaded.some((u) => u.id === a.id)), attachments, attachmentCount: attachments.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/:slug/bugs/:id/attachments
// Who: anyone who can see the bug (see bugAccessFor).
router.get('/:id/attachments', requireBugUser, bugAttachmentAccess('view'), async (req, res) => {
  try {
    const bug = req.bugRow;
    res.json(await attachmentsForBug(req, bug.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/:slug/bugs/:id/attachments/:attId/download — streams the file:
// inline for images/PDF, as a download for everything else.
// Who: anyone who can see the bug (see bugAccessFor).
router.get('/:id/attachments/:attId/download', requireBugUser, bugAttachmentAccess('view'), async (req, res) => {
  try {
    const bug = req.bugRow;
    const att = await req.db('bug_attachments').where({ id: req.params.attId, bug_id: bug.id }).first();
    if (!att) return res.status(404).json({ error: 'Attachment not found' });
    const buffer = await downloadBuffer(att.blob_name, BUG_ATTACHMENTS_CONTAINER);
    if (!buffer) return res.status(404).json({ error: 'The file for this attachment is missing.' });
    const ext = extOf(att.file_name);
    const type = ATTACHMENT_TYPES[ext] || 'application/octet-stream';
    const asciiName = safeFileName(att.file_name);
    res.set({
      'Content-Type': type,
      'Content-Length': buffer.length,
      'Content-Disposition': `${isInlineType(ext) ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(att.file_name)}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    });
    res.send(buffer);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/:slug/bugs/:id/attachments/:attId — the uploader, or a
// superadmin/manager.
router.delete('/:id/attachments/:attId', requireBugUser, bugAttachmentAccess('view'), async (req, res) => {
  try {
    const bug = req.bugRow;
    const att = await req.db('bug_attachments').where({ id: req.params.attId, bug_id: bug.id }).first();
    if (!att) return res.status(404).json({ error: 'Attachment not found' });
    const isUploader = String(att.uploaded_by || '').trim().toLowerCase() === String(req.bugUser.name || '').trim().toLowerCase();
    if (!isUploader && !req.bugAccess.isAdmin) {
      return res.status(403).json({ error: 'Only the person who attached this file, or an admin, can remove it.' });
    }
    await req.db.transaction(async (trx) => {
      await trx('bug_attachments').where({ id: att.id }).delete();
      await appendAudit(trx, bug, req.bugUser.name, `Removed attachment ${att.file_name}`);
    });
    try { await deleteBlob(att.blob_name, BUG_ATTACHMENTS_CONTAINER); }
    catch (e) { console.error(`[bugs] could not delete attachment file ${att.blob_name}: ${e.message}`); }

    console.info(`[bugs] ${req.bugUser.name} (${req.bugUser.id}) removed attachment ${att.file_name} from ${bug.id} company=${req.company.slug}`);
    const saved = rowToBug(await req.db('bugs').where({ id: bug.id }).first());
    const attachments = await attachmentsForBug(req, bug.id);
    req.io.to(req.company.slug).emit('bug:updated', { ...saved, attachments, attachmentCount: attachments.length });
    res.json({ removed: att.id, attachments, attachmentCount: attachments.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;