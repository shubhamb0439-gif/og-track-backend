const express = require('express');
const { requireAuth } = require('../utils/auth');
const { unpackRow } = require('../utils/fields');
const router = express.Router();

/**
 * Executive Overview KPI drill-down. Each of the 12 KPI cards on the
 * Executive Overview dashboard (frontend: ogtrack-frontend/index.html,
 * renderCeoDashboard()) is computed CLIENT-SIDE today by fetching full row
 * lists from existing endpoints and filtering in JS — there is no backend
 * aggregate for any of them. This file replicates each card's EXACT filter
 * logic server-side, over the SAME underlying tables, so a card's count and
 * this endpoint's row list always agree.
 */

const todayStr = () => new Date().toISOString().slice(0, 10);
const dTime = (v) => { if (!v) return null; return (v instanceof Date) ? v.toISOString() : new Date(v).toISOString(); };
const dOnly = (v) => { if (v == null) return null; return (v instanceof Date) ? v.toISOString().slice(0, 10) : String(v).slice(0, 10); };
const safeParse = (s) => { try { return JSON.parse(s); } catch { return {}; } };

// No company-timezone concept exists anywhere in this codebase (no
// companies.timezone column, no tz library in use) — every other "today"/
// "9:30 late" check in this app runs on naive server time. The Executive
// Overview card's own late-check specifically does `new Date(clockIn)
// .getHours()` in the ADMIN'S OWN BROWSER — for every real OG Track tenant
// today that's India. To make this endpoint's count match what that admin
// actually sees on screen, the late-check below converts to IST (UTC+5:30)
// explicitly rather than using raw server UTC hours. If a non-Indian tenant
// is ever onboarded, this assumption needs revisiting — flagged here rather
// than silently baked in.
const IST_OFFSET_MINUTES = 330;
function isLateIST(clockIn) {
  if (!clockIn) return false;
  const shifted = new Date(new Date(clockIn).getTime() + IST_OFFSET_MINUTES * 60000);
  const h = shifted.getUTCHours();
  const m = shifted.getUTCMinutes();
  return h > 9 || (h === 9 && m > 30);
}

// users.department/designation have no dedicated columns (confirmed against
// 01_core_tenant.sql) — "designation" maps to the existing `role` column
// (the closest real concept this schema has); "department" is read from
// extra_json.department if a tenant has ever stored one there (same
// overflow-column convention every other module in this app already uses),
// otherwise null.
function deptDesignation(u) {
  if (!u) return { department: null, designation: null };
  const extra = u.extra_json ? safeParse(u.extra_json) : {};
  return { department: extra.department || null, designation: u.role || null };
}

const KPI_TITLES = {
  total_employees: 'Total Employees',
  present_today: 'Present Today',
  absent_today: 'Absent Today',
  on_leave: 'On Leave',
  late_checkins: 'Late Check-ins',
  remote_workers: 'Remote Workers',
  open_positions: 'Open Positions',
  in_pipeline: 'In Pipeline',
  interviews_today: 'Interviews Today',
  offers_released: 'Offers Released',
  pending_approvals: 'Pending Approvals',
  active_projects: 'Active Projects',
};

// Which enabled_modules key(s) back each card. pending_approvals is handled
// specially below (it's a union of two independently-gated sources: either
// one being enabled is enough to show SOMETHING; 404 only if NEITHER is).
// total_employees has no module requirement — matches /api/:slug/users being
// mounted with no requireModule gate at all.
const KPI_MODULES = {
  total_employees: null,
  present_today: ['attendance'],
  absent_today: ['attendance'],
  on_leave: ['attendance'],
  late_checkins: ['attendance'],
  remote_workers: ['attendance'],
  open_positions: ['hr_jobs'],
  in_pipeline: ['hr_candidates'],
  interviews_today: ['hr_interviews'],
  offers_released: ['hr_candidates'],
  pending_approvals: ['attendance', 'sub_tickets'],
  active_projects: ['projects'],
};

const COLS = {
  employee: [
    { key: 'name', label: 'Name' },
    { key: 'department', label: 'Department' },
    { key: 'designation', label: 'Designation' },
    { key: 'checkInTime', label: 'Check-in Time' },
    { key: 'status', label: 'Status' },
  ],
  employeeNoCheckIn: [
    { key: 'name', label: 'Name' },
    { key: 'department', label: 'Department' },
    { key: 'designation', label: 'Designation' },
    { key: 'status', label: 'Status' },
  ],
  leave: [
    { key: 'name', label: 'Name' },
    { key: 'leaveType', label: 'Leave Type' },
    { key: 'from', label: 'From' },
    { key: 'to', label: 'To' },
  ],
  recruitment: [
    { key: 'name', label: 'Candidate / Position' },
    { key: 'stage', label: 'Stage' },
    { key: 'date', label: 'Date' },
  ],
  approvals: [
    { key: 'type', label: 'Type' },
    { key: 'requestedBy', label: 'Requested By' },
    { key: 'date', label: 'Date' },
    { key: 'submittedOn', label: 'Submitted On' },
  ],
  project: [
    { key: 'name', label: 'Project Name' },
    { key: 'owner', label: 'Owner' },
    { key: 'status', label: 'Status' },
    { key: 'progress', label: 'Progress' },
  ],
};

// ── Per-KPI row builders — each mirrors the EXACT filter the frontend's
//    renderCeoDashboard() uses for that same card. ──────────────────────────

async function buildTotalEmployees(req) {
  const rows = await req.db('users').whereNot({ role: 'superadmin' }).orderBy('name');
  const data = rows.map((u) => {
    const { department, designation } = deptDesignation(u);
    return { id: u.id, name: u.name, department, designation, status: u.status };
  });
  return { columns: COLS.employeeNoCheckIn, rows: data, link: null };
}

async function buildPresentToday(req, date) {
  const rows = await req.db('attendance').where({ date }).whereNotNull('clock_in').orderBy('user_name');
  const users = await usersById(req, rows.map((r) => r.user_id));
  const data = rows.map((r) => {
    const { department, designation } = deptDesignation(users.get(r.user_id));
    return { id: r.id, name: r.user_name, department, designation, checkInTime: dTime(r.clock_in), status: r.status };
  });
  return { columns: COLS.employee, rows: data, link: { view: 'attendance', filter: { date } } };
}

async function buildAbsentToday(req, date) {
  const employees = await req.db('users').whereNot({ role: 'superadmin' }).orderBy('name');
  const presentRows = await req.db('attendance').where({ date }).whereNotNull('clock_in');
  const presentIds = new Set(presentRows.map((r) => r.user_id));
  const leaveRows = await req.db('leave_requests').where({ status: 'approved' }).where('from_date', '<=', date).where('to_date', '>=', date);
  const onLeaveIds = new Set(leaveRows.map((r) => r.user_id));
  const absentees = employees.filter((u) => !presentIds.has(u.id) && !onLeaveIds.has(u.id));
  const data = absentees.map((u) => {
    const { department, designation } = deptDesignation(u);
    return { id: u.id, name: u.name, department, designation, status: u.status };
  });
  return { columns: COLS.employeeNoCheckIn, rows: data, link: { view: 'attendance', filter: { date } } };
}

async function buildOnLeave(req, date) {
  const rows = await req.db('leave_requests')
    .where({ status: 'approved' }).where('from_date', '<=', date).where('to_date', '>=', date)
    .orderBy('user_name');
  const data = rows.map((r) => ({ id: r.id, name: r.user_name, leaveType: r.leave_type, from: dOnly(r.from_date), to: dOnly(r.to_date) }));
  return { columns: COLS.leave, rows: data, link: { view: 'attendance', filter: { tab: 'leave' } } };
}

async function buildLateCheckins(req, date) {
  const rows = await req.db('attendance').where({ date }).whereNotNull('clock_in').orderBy('user_name');
  const late = rows.filter((r) => isLateIST(r.clock_in));
  const users = await usersById(req, late.map((r) => r.user_id));
  const data = late.map((r) => {
    const { department, designation } = deptDesignation(users.get(r.user_id));
    return { id: r.id, name: r.user_name, department, designation, checkInTime: dTime(r.clock_in), status: r.status };
  });
  return { columns: COLS.employee, rows: data, link: { view: 'attendance', filter: { date } } };
}

async function buildRemoteWorkers(req, date) {
  // The attendance table's `mode` column is only ever written as 'qr' or left
  // null anywhere in this backend (confirmed) — nothing sets it to 'remote'.
  // This faithfully replicates the dashboard card's own filter rather than
  // inventing data it doesn't have; it will legitimately return 0 rows until
  // a real remote-clock-in feature exists.
  const rows = await req.db('attendance').where({ date, mode: 'remote' }).whereNotNull('clock_in').orderBy('user_name');
  const users = await usersById(req, rows.map((r) => r.user_id));
  const data = rows.map((r) => {
    const { department, designation } = deptDesignation(users.get(r.user_id));
    return { id: r.id, name: r.user_name, department, designation, checkInTime: dTime(r.clock_in), status: r.status };
  });
  return { columns: COLS.employee, rows: data, link: { view: 'attendance', filter: { date } } };
}

async function buildOpenPositions(req) {
  const rows = await req.db('jobs').orderBy('created_at', 'desc');
  const filtered = rows.filter((j) => j.status === 'published' || j.status === 'open' || !j.status);
  const data = filtered.map((j) => ({ id: j.id, name: j.title, stage: j.status || 'draft', date: dTime(j.created_at) }));
  return { columns: COLS.recruitment, rows: data, link: { view: 'hr_jobs', filter: null } };
}

async function buildInPipeline(req) {
  const rows = await req.db('candidates').orderBy('applied_at', 'desc');
  const filtered = rows.filter((c) => c.status !== 'rejected' && c.status !== 'joined');
  const data = filtered.map((c) => ({ id: c.id, name: c.name, stage: c.status, date: dTime(c.applied_at) }));
  return { columns: COLS.recruitment, rows: data, link: { view: 'hr_candidates', filter: null } };
}

async function buildInterviewsToday(req, date) {
  const rows = await req.db('interviews').orderBy('scheduled_at', 'desc');
  const todays = rows.filter((i) => i.scheduled_at && dTime(i.scheduled_at).slice(0, 10) === date);
  const candidateIds = [...new Set(todays.map((i) => i.candidate_id).filter(Boolean))];
  const candidates = candidateIds.length ? await req.db('candidates').whereIn('id', candidateIds) : [];
  const candById = new Map(candidates.map((c) => [c.id, c]));
  const data = todays.map((i) => ({
    id: i.id,
    name: candById.get(i.candidate_id)?.name || '(unknown candidate)',
    stage: i.status,
    date: dTime(i.scheduled_at),
  }));
  return { columns: COLS.recruitment, rows: data, link: { view: 'hr_interviews', filter: { date } } };
}

async function buildOffersReleased(req) {
  const rows = await req.db('candidates').where({ status: 'offer_released' }).orderBy('applied_at', 'desc');
  const data = rows.map((c) => {
    let offerDate = null;
    try {
      const hist = JSON.parse(c.status_history || '[]');
      offerDate = [...hist].reverse().find((h) => h.status === 'offer_released')?.timestamp || null;
    } catch (_) { /* malformed history — fall through to appliedAt */ }
    return { id: c.id, name: c.name, stage: c.status, date: offerDate || dTime(c.applied_at) };
  });
  return { columns: COLS.recruitment, rows: data, link: { view: 'hr_candidates', filter: { status: 'offer_released' } } };
}

// Union of 3 independently-gated sources (leave + regularization requests
// are both "attendance"; subscription/expense requests are "sub_tickets").
// Not "timesheets" — this codebase has no timesheet table; the third source
// is sub_tickets (subscription/expense requests), matching what the
// dashboard's own 'T' badge actually counts.
async function buildPendingApprovals(req, enabledModules) {
  const rows = [];
  if (enabledModules.includes('attendance')) {
    const leave = await req.db('leave_requests').where({ status: 'pending' });
    for (const l of leave) {
      rows.push({ id: l.id, type: 'Leave', requestedBy: l.user_name, date: dOnly(l.from_date), submittedOn: dTime(l.created_at) });
    }
    const reg = await req.db('regularize_requests').where({ status: 'pending' });
    for (const r of reg) {
      rows.push({ id: r.id, type: 'Regularization', requestedBy: r.user_name, date: dOnly(r.date), submittedOn: dTime(r.created_at) });
    }
  }
  if (enabledModules.includes('sub_tickets')) {
    const tix = await req.db('sub_tickets').where((qb) => qb.where('status', 'pending').orWhere('status', 'open'));
    for (const t of tix) {
      rows.push({ id: t.id, type: 'Expense/Subscription Request', requestedBy: t.raised_by_name, date: dTime(t.created_at), submittedOn: dTime(t.created_at) });
    }
  }
  rows.sort((a, b) => new Date(b.submittedOn) - new Date(a.submittedOn));
  return { columns: COLS.approvals, rows, link: null };
}

async function buildActiveProjects(req) {
  const rows = (await req.db('projects').orderBy('created_at', 'desc')).map(unpackRow);
  const filtered = rows.filter((p) => p.status === 'active' || !p.status);
  const data = filtered.map((p) => ({
    id: p.id,
    name: p.name,
    owner: (Array.isArray(p.managers) && p.managers[0]) || null,
    status: p.status || 'active',
    progress: p.progress != null ? p.progress : null,
  }));
  return { columns: COLS.project, rows: data, link: { view: 'projects', filter: null } };
}

async function usersById(req, ids) {
  const unique = [...new Set(ids)].filter(Boolean);
  if (!unique.length) return new Map();
  const rows = await req.db('users').whereIn('id', unique);
  return new Map(rows.map((u) => [u.id, u]));
}

// GET /api/:slug/dashboard/kpi/:kpiKey?date=YYYY-MM-DD
router.get('/kpi/:kpiKey', requireAuth, async (req, res) => {
  try {
    const { kpiKey } = req.params;
    if (!(kpiKey in KPI_TITLES)) return res.status(404).json({ error: 'Unknown KPI key' });

    if (req.auth.slug !== req.company.slug) {
      return res.status(401).json({ error: 'Token is not valid for this company' });
    }
    // The Executive Overview dashboard is a superadmin-only view in the
    // frontend today (none of the list endpoints it draws from enforce that
    // themselves, except /attendance/all) — enforced server-side here rather
    // than relying on the frontend to hide the button.
    if (req.auth.role !== 'superadmin') {
      return res.status(403).json({ error: 'Not authorized to view Executive Overview data' });
    }

    const enabledModules = Array.isArray(req.company.enabled_modules) ? req.company.enabled_modules : [];
    const required = KPI_MODULES[kpiKey];
    if (required && !required.some((m) => enabledModules.includes(m))) {
      return res.status(404).json({ error: 'MODULE_DISABLED' });
    }

    const date = req.query.date || todayStr();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date must be in YYYY-MM-DD format' });
    }

    let built;
    switch (kpiKey) {
      case 'total_employees': built = await buildTotalEmployees(req); break;
      case 'present_today': built = await buildPresentToday(req, date); break;
      case 'absent_today': built = await buildAbsentToday(req, date); break;
      case 'on_leave': built = await buildOnLeave(req, date); break;
      case 'late_checkins': built = await buildLateCheckins(req, date); break;
      case 'remote_workers': built = await buildRemoteWorkers(req, date); break;
      case 'open_positions': built = await buildOpenPositions(req); break;
      case 'in_pipeline': built = await buildInPipeline(req); break;
      case 'interviews_today': built = await buildInterviewsToday(req, date); break;
      case 'offers_released': built = await buildOffersReleased(req); break;
      case 'pending_approvals': built = await buildPendingApprovals(req, enabledModules); break;
      case 'active_projects': built = await buildActiveProjects(req); break;
      default: return res.status(404).json({ error: 'Unknown KPI key' });
    }

    const count = built.rows.length;
    res.json({
      kpiKey,
      title: KPI_TITLES[kpiKey],
      count,
      columns: built.columns,
      rows: built.rows.slice(0, 500),
      link: built.link || null,
    });
  } catch (e) {
    console.error(`GET /dashboard/kpi/${req.params.kpiKey} failed:`, e);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
