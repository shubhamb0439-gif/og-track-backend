// Cajo UV Laser ROI Calculator — backend for the standalone page cajo-roi.html.
//
// Ported from the old Azure Functions app (login, rates, save, load, send) so
// the calculator talks to the OG Track backend instead of its own API. The
// request and response shapes are kept exactly as before (errors are
// { message }, not OG Track's usual { error }) so the page's code didn't have
// to change beyond its API address.
//
// Mounted in server.js as  /api/:slug/roi  with its own 10 MB JSON parser
// (an emailed PDF arrives base64-encoded and can exceed the global 5 MB
// limit), BEFORE the global parser. Only the tenant named in ROI_TENANT_SLUG
// (default "cajo") can use it — every other slug gets a 404 without touching
// any database.
//
// Sign-in is NOT OG Track sign-in: staff type one shared stand password
// (ROI_APP_PASSWORD) and get a signed token valid ROI_TOKEN_DAYS days. No
// sessions table — changing the password or ROI_TOKEN_SECRET signs every
// laptop out.
//
// Mail goes through Microsoft Graph. By default it reuses AIDA's app
// registration and sends as AIDA's mailbox (aida@sanj.co); ROI_GRAPH_* and
// ROI_MAIL_SENDER override that if Cajo gets its own sender later.
//
// Every save / print / email is a row in dbo.CajoRoiCalculations in the
// tenant database (ogtrack-sql-schema/tenant/patch_28_cajo_roi_calculations.sql).

const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const config = require('../config');

const router = express.Router();
const env = process.env;
const TABLE = 'CajoRoiCalculations';

/* ---------- settings ---------- */
const cfg = {
  tenantSlug: () => (env.ROI_TENANT_SLUG || 'cajo').toLowerCase(),
  password: () => env.ROI_APP_PASSWORD || '',
  tokenSecret: () => env.ROI_TOKEN_SECRET || '',
  tokenDays: () => +(env.ROI_TOKEN_DAYS || 30),
  // Mail credentials: ROI_GRAPH_* if set (e.g. a Cajo-owned app registration
  // later), otherwise AIDA's existing Microsoft Graph app (MS_GRAPH_*), which
  // already sends as AIDA's mailbox (aida@sanj.co) — so the calculator's mail
  // works with no extra Microsoft 365 setup. AIDA's inbox monitor only reads
  // the INBOX; these sends land in Sent Items, and replies go to Janne
  // (ROI_MAIL_REPLY_TO / ROI_MAIL_BCC), not to AIDA.
  graphTenant: () => env.ROI_GRAPH_TENANT_ID || config.microsoftGraph.tenantId || '',
  graphClient: () => env.ROI_GRAPH_CLIENT_ID || config.microsoftGraph.clientId || '',
  graphSecret: () => env.ROI_GRAPH_CLIENT_SECRET || config.microsoftGraph.clientSecret || '',
  sender: () => env.ROI_MAIL_SENDER || config.microsoftGraph.mailbox || 'aida@sanj.co',
  senderName: () => env.ROI_MAIL_SENDER_NAME || 'Cajo ROI',
  bcc: () => env.ROI_MAIL_BCC || 'janne.makela@cajotechnologies.com',
  // Unset -> replies go to the BCC address (Janne). Set to "" to keep replies in roi@cajo.in.
  replyTo: () => (env.ROI_MAIL_REPLY_TO === undefined ? cfg.bcc() : env.ROI_MAIL_REPLY_TO),
  sendPerHour: () => +(env.ROI_SEND_LIMIT_PER_HOUR || 40),
};
const SUBJECT = 'Cajo Lasers ROI Calculation';

/* ---------- tenant gate ---------- */
// Runs before resolveTenant (see server.js) so other companies' slugs never
// open a DB connection.
function onlyRoiTenant(req, res, next) {
  if (String(req.params.slug || '').toLowerCase() !== cfg.tenantSlug()) return res.status(404).json({ message: 'Not found' });
  next();
}

/* ---------- password + tokens ---------- */
// Token = v1.<expiry ms>.<HMAC>. The HMAC key includes the password, so
// changing ROI_APP_PASSWORD (or ROI_TOKEN_SECRET) invalidates every token.
const secret = () => cfg.tokenSecret() + '|' + cfg.password();
const sign = exp => crypto.createHmac('sha256', secret()).update('v1.' + exp).digest('base64url');
const sameText = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
function makeToken() {
  const exp = Date.now() + cfg.tokenDays() * 864e5;
  return { token: `v1.${exp}.${sign(exp)}`, exp };
}
function checkToken(t) {
  if (!cfg.password() || !cfg.tokenSecret() || typeof t !== 'string') return false;
  const [v, exp, sig] = t.split('.');
  if (v !== 'v1' || !exp || !sig || +exp < Date.now()) return false;
  return sameText(sign(exp), sig);
}
const passwordOk = p => !!cfg.password() && typeof p === 'string' && sameText(p, cfg.password());
function requireRoiAuth(req, res, next) {
  const t = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!checkToken(t)) return res.status(401).json({ message: 'Password required' });
  next();
}

/* ---------- rate limits (per client IP; server.js sets trust proxy) ---------- */
const limiter = (windowMs, limit, message) => rateLimit({
  windowMs, limit, standardHeaders: true, legacyHeaders: false, message: { message },
});
const loginLimit = limiter(15 * 60e3, 10, 'Too many attempts. Wait 15 minutes.');
const loadLimit = limiter(15 * 60e3, 30, 'Too many attempts. Wait 15 minutes.');
const saveLimit = limiter(3600e3, 120, 'Too many requests, retrying later');
const sendLimit = rateLimit({
  windowMs: 3600e3, limit: () => cfg.sendPerHour(), standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many requests, retrying later' },
});

/* ---------- validation ---------- */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const REF_RE = /^CAJO-ROI-[0-9A-Z-]{10,50}$/;
const MAX_PDF_BYTES = 6 * 1024 * 1024;
const str = (v, max) => (typeof v === 'string' ? v.trim() : '').slice(0, max);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function validate(b, { needPdf }) {
  const errs = [];
  if (!b || typeof b !== 'object') return { errs: ['body'] };
  const c = b.customer || {};
  const cust = { name: str(c.name, 100), company: str(c.company, 120), email: str(c.email, 160), mobile: str(c.mobile, 30), projectRef: str(c.projectRef, 120) };
  for (const k of Object.keys(cust)) if (!cust[k]) errs.push(k);
  if (cust.email && !EMAIL_RE.test(cust.email)) errs.push('email');
  const digits = cust.mobile.replace(/\D/g, '');
  if (cust.mobile && (!/^[+\d\s().-]+$/.test(cust.mobile) || digits.length < 7 || digits.length > 15)) errs.push('mobile');
  const ref = str(b.recordRef, 60);
  if (!REF_RE.test(ref)) errs.push('recordRef');
  const pdf = typeof b.pdfBase64 === 'string' ? b.pdfBase64 : '';
  if (needPdf && (!pdf || !/^[A-Za-z0-9+/=]+$/.test(pdf.slice(0, 200)) || pdf.length * 0.75 > MAX_PDF_BYTES)) errs.push('pdf');
  const inputs = b.inputs && typeof b.inputs === 'object' ? b.inputs : {};
  if (JSON.stringify(inputs).length > 20000) errs.push('inputs');
  return {
    errs, cust, ref, pdf, inputs,
    action: ['email', 'print', 'save'].includes(b.action) ? b.action : 'save',
    lang: ['en', 'fi', 'th'].includes(b.lang) ? b.lang : 'en',
    preparedBy: str(b.preparedBy, 80) || '-',
    when: str(b.clientDisplay, 80) || new Date().toISOString(),
    clientIso: str(b.clientIso, 40), tz: str(b.timeZone, 60),
    settings: b.settings && typeof b.settings === 'object' ? b.settings : {},
    results: b.results && typeof b.results === 'object' ? b.results : {},
  };
}

/* ---------- storage (tenant DB via req.db) ---------- */
// SQL Server error 208 = "Invalid object name" -> the table hasn't been created yet.
const tableMissing = e => e && (e.number === 208 || /Invalid object name/i.test(e.message || ''));
function dbError(res, e) {
  console.error('[roi] database error:', e && e.message);
  if (tableMissing(e)) return res.status(503).json({ message: 'Saving is not set up on the server (no database)' });
  return res.status(502).json({ message: 'Database unavailable' });
}

async function insertRecord(db, v, status, error) {
  await db(TABLE).insert({
    RecordRef: v.ref, Action: v.action, ClientTimestamp: v.clientIso || null, ClientTimeDisplay: v.when, ClientTimeZone: v.tz || null,
    Lang: v.lang, PreparedBy: v.preparedBy, CustomerName: v.cust.name, Company: v.cust.company, Email: v.cust.email,
    Mobile: v.cust.mobile, ProjectRef: v.cust.projectRef, SettingsJson: JSON.stringify(v.settings),
    InputsJson: JSON.stringify(v.inputs), ResultsJson: JSON.stringify(v.results), MailStatus: status,
    MailError: error ? String(error).slice(0, 400) : null,
  });
}
// Latest row for this reference; email must match (case-insensitive) unless email === null.
async function findRecord(db, ref, email) {
  const row = await db(TABLE).where({ RecordRef: ref }).orderBy('Id', 'desc').first();
  if (!row) return null;
  if (email !== null && String(row.Email).toLowerCase() !== String(email).trim().toLowerCase()) return null;
  return row;
}
// Outbox retries must never email twice. Checked in the DB (survives restarts
// and multiple instances) plus a short in-memory guard for in-flight retries.
const recentlySent = new Map(); // `${ref}|${action}` -> time
async function alreadySent(db, v) {
  const key = v.ref + '|' + v.action, now = Date.now();
  for (const [k, t] of recentlySent) if (now - t > 864e5) recentlySent.delete(k);
  if (recentlySent.has(key)) return true;
  try {
    const row = await db(TABLE).where({ RecordRef: v.ref, Action: v.action, MailStatus: 'sent' }).first('Id');
    return !!row;
  } catch (e) {
    return false; // table missing / DB down: fall back to the in-memory guard only
  }
}

/* ---------- Microsoft Graph (client credentials, app-only Mail.Send) ---------- */
let graphTok = { v: null, exp: 0 };
async function graphToken() {
  if (graphTok.v && Date.now() < graphTok.exp - 60e3) return graphTok.v;
  const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(cfg.graphTenant())}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: cfg.graphClient(), client_secret: cfg.graphSecret(), scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error('Graph token failed: ' + r.status + ' ' + (await r.text()).slice(0, 300));
  const j = await r.json();
  graphTok = { v: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return graphTok.v;
}
async function sendMail({ to, bcc, subject, html, pdfName, pdf, replyTo }) {
  const message = {
    subject,
    from: { emailAddress: { address: cfg.sender(), name: cfg.senderName() } },
    body: { contentType: 'HTML', content: html },
    toRecipients: to.map(a => ({ emailAddress: { address: a } })),
    bccRecipients: (bcc || []).filter(Boolean).map(a => ({ emailAddress: { address: a } })),
    attachments: [{ '@odata.type': '#microsoft.graph.fileAttachment', name: pdfName, contentType: 'application/pdf', contentBytes: pdf }],
  };
  if (replyTo) message.replyTo = [{ emailAddress: { address: replyTo } }];
  const r = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(cfg.sender())}/sendMail`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + (await graphToken()), 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, saveToSentItems: true }),
    signal: AbortSignal.timeout(30000),
  });
  if (r.status !== 202) throw new Error('Graph sendMail failed: ' + r.status + ' ' + (await r.text()).slice(0, 300));
}

/* ---------- email bodies ---------- */
const BODY = {
  en: d => `<p>Dear ${d.name},</p><p>Thank you for visiting Cajo Technologies. Attached is your Cajo UV laser ROI calculation for project <b>${d.ref}</b>, prepared by ${d.by} on ${d.when}.</p><p>Reference: ${d.id}</p><p>If you have any questions or would like a sample marking, simply reply to this email.</p><p>Kind regards,<br>Cajo Technologies Oy<br>Contact: Janne Mäkelä, janne.makela@cajotechnologies.com<br><a href="https://cajotechnologies.com">cajotechnologies.com</a></p>`,
  fi: d => `<p>Hyvä ${d.name},</p><p>Kiitos vierailustasi Cajo Technologiesin osastolla. Liitteenä on Cajo UV-laserin ROI-laskelma projektille <b>${d.ref}</b>. Laskelman laati ${d.by} ${d.when}.</p><p>Viite: ${d.id}</p><p>Jos sinulla on kysyttävää tai haluat koemerkinnän, vastaa tähän viestiin.</p><p>Ystävällisin terveisin<br>Cajo Technologies Oy<br>Yhteyshenkilö: Janne Mäkelä, janne.makela@cajotechnologies.com<br><a href="https://cajotechnologies.com">cajotechnologies.com</a></p>`,
  th: d => `<p>เรียน คุณ${d.name}</p><p>ขอบคุณที่แวะเยี่ยมชม Cajo Technologies ไฟล์แนบคือผลการคำนวณ ROI เลเซอร์ UV ของ Cajo สำหรับโครงการ <b>${d.ref}</b> จัดทำโดย ${d.by} เมื่อ ${d.when}</p><p>เลขอ้างอิง: ${d.id}</p><p>หากมีคำถามหรือต้องการทดสอบการมาร์กชิ้นงานตัวอย่าง กรุณาตอบกลับอีเมลนี้</p><p>ขอแสดงความนับถือ<br>Cajo Technologies Oy<br>ติดต่อ: Janne Mäkelä, janne.makela@cajotechnologies.com<br><a href="https://cajotechnologies.com">cajotechnologies.com</a></p>`,
};
function internalBody(v) {
  const r = v.results || {};
  const row = (k, x) => `<tr><td style="padding:3px 10px 3px 0;color:#636466">${k}</td><td style="padding:3px 0"><b>${esc(x)}</b></td></tr>`;
  return `<p>ROI calculation <b>${v.action === 'print' ? 'PRINTED' : 'EMAILED'}</b> at the stand.</p><table>${
    row('Reference', v.ref) + row('Date / time', v.when) + row('Prepared by', v.preparedBy) +
    row('Customer', v.cust.name) + row('Company', v.cust.company) + row('Email', v.cust.email) + row('Mobile', v.cust.mobile) +
    row('Project reference', v.cust.projectRef) + row('Language', v.lang) +
    row('Payback', r.paybackText) + row('Saving per year', `${r.savingPerYear} ${(v.settings || {}).currency || ''}`) +
    row('ROI', r.roiPct == null ? '-' : r.roiPct + '%')}</table><p>The full calculation is attached as PDF.</p>`;
}

/* ================= routes ================= */

// POST /login  { password } -> { token, exp }
router.post('/login', loginLimit, (req, res) => {
  if (!cfg.password() || !cfg.tokenSecret()) return res.status(503).json({ message: 'ROI_APP_PASSWORD / ROI_TOKEN_SECRET is not set on the server' });
  if (!passwordOk((req.body || {}).password)) return res.status(401).json({ message: 'Wrong password' });
  res.json(makeToken());
});

// GET /rates -> ECB daily euro reference rates, cached 6 h. Public (no password), as before.
// AED is not published by the ECB; it is pegged to the US dollar at 3.6725.
const ECB = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml';
const WANT = ['USD', 'GBP', 'THB', 'INR'];
let ratesCache = null;
router.get('/rates', async (_req, res) => {
  if (ratesCache && Date.now() - ratesCache.at < 6 * 3600e3) return res.json(ratesCache.body);
  try {
    const r = await fetch(ECB, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error('ECB ' + r.status);
    const xml = await r.text();
    const date = (xml.match(/time=['"](\d{4}-\d{2}-\d{2})['"]/) || [])[1];
    const rates = { EUR: 1 };
    for (const m of xml.matchAll(/currency=['"]([A-Z]{3})['"]\s+rate=['"]([\d.]+)['"]/g)) if (WANT.includes(m[1])) rates[m[1]] = +m[2];
    if (!date || WANT.some(c => !(rates[c] > 0))) throw new Error('ECB feed incomplete');
    rates.AED = +(rates.USD * 3.6725).toFixed(4);
    const body = { source: 'ECB', date, rates };
    ratesCache = { at: Date.now(), body };
    res.json(body);
  } catch (e) {
    console.error('[roi] rates:', e.message);
    if (ratesCache) return res.json(ratesCache.body);
    res.status(502).json({ message: 'Rates unavailable' });
  }
});

// POST /save — stores settings + all inputs + results under the reference.
router.post('/save', requireRoiAuth, saveLimit, async (req, res) => {
  const v = validate({ ...(req.body || {}), action: 'save' }, { needPdf: false });
  if (v.errs.length) return res.status(400).json({ message: 'Invalid fields: ' + [...new Set(v.errs)].join(', ') });
  try {
    if (await findRecord(req.db, v.ref, null)) return res.json({ ok: true, ref: v.ref, duplicate: true }); // outbox retry
    await insertRecord(req.db, v, 'saved');
  } catch (e) { return dbError(res, e); }
  res.json({ ok: true, ref: v.ref });
});

// POST /load { ref, email } — both must match, so references can't be guessed or browsed.
router.post('/load', requireRoiAuth, loadLimit, async (req, res) => {
  const body = req.body || {};
  const ref = str(body.ref, 60).toUpperCase(), email = str(body.email, 160);
  if (!REF_RE.test(ref) || !email) return res.status(400).json({ message: 'Reference and email required' });
  let row;
  try { row = await findRecord(req.db, ref, email); } catch (e) { return dbError(res, e); }
  if (!row) return res.status(404).json({ message: 'Not found' });
  const parse = s => { try { return JSON.parse(s || '{}'); } catch { return {}; } };
  res.json({
    ref: row.RecordRef, action: row.Action, savedAt: row.ClientTimeDisplay || row.ServerTimeUtc, preparedBy: row.PreparedBy,
    customer: { name: row.CustomerName, company: row.Company, email: row.Email, mobile: row.Mobile, projectRef: row.ProjectRef },
    settings: parse(row.SettingsJson), inputs: parse(row.InputsJson),
  });
});

// POST /send — action "email": To customer, BCC Janne, Reply-To Janne.
//              action "print": To Janne only (copy of what was printed).
router.post('/send', requireRoiAuth, sendLimit, async (req, res) => {
  const v = validate(req.body, { needPdf: true });
  if (v.errs && v.errs[0] === 'body') return res.status(400).json({ message: 'Invalid JSON' });
  if (v.action === 'save') return res.status(400).json({ message: 'Invalid action' });
  if (v.errs.length) return res.status(400).json({ message: 'Invalid fields: ' + [...new Set(v.errs)].join(', ') });
  if (!cfg.graphTenant() || !cfg.graphClient() || !cfg.graphSecret()) {
    console.error('[roi] send: ROI_GRAPH_* settings are missing');
    return res.status(502).json({ message: 'Mail service unavailable' }); // client keeps it in the outbox
  }
  if (await alreadySent(req.db, v)) return res.json({ ok: true, ref: v.ref, duplicate: true });

  const d = { name: esc(v.cust.name), ref: esc(v.cust.projectRef), by: esc(v.preparedBy), when: esc(v.when), id: esc(v.ref) };
  try {
    if (v.action === 'email') {
      await sendMail({ to: [v.cust.email], bcc: [cfg.bcc()], subject: SUBJECT, html: BODY[v.lang](d), pdfName: v.ref + '.pdf', pdf: v.pdf, replyTo: cfg.replyTo() });
    } else {
      await sendMail({ to: [cfg.bcc()], subject: `${SUBJECT} – printed – ${v.cust.company}`, html: internalBody(v), pdfName: v.ref + '.pdf', pdf: v.pdf, replyTo: v.cust.email });
    }
    recentlySent.set(v.ref + '|' + v.action, Date.now());
  } catch (err) {
    console.error('[roi] send failed:', err.message);
    try { await insertRecord(req.db, v, 'failed', err.message); } catch (e) { console.error('[roi] SQL log failed:', e.message); }
    return res.status(502).json({ message: 'Mail service unavailable' }); // client keeps it in the outbox and retries
  }
  try { await insertRecord(req.db, v, 'sent'); } catch (e) { console.error('[roi] SQL log failed:', e.message); }
  res.json({ ok: true, ref: v.ref });
});

module.exports = { router, onlyRoiTenant };
