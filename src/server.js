const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const helmet = require('helmet');
const config = require('./config');
const coreDb = require('./db/core');

// AIDA roadmap item 21 — shared origin check for both Express's CORS and
// Socket.IO's CORS, so the two can never silently drift apart. `origin`
// is undefined for non-browser/same-origin requests (curl, server-to-server
// webhook calls, Postman) — those are allowed through; this check only ever
// restricts browser-originated cross-origin calls.
function isAllowedOrigin(origin) {
  if (!origin) return true;
  if (config.security.corsAllowedOrigins.includes(origin)) return true;
  if (config.security.corsAllowedOriginSuffixes.some((suffix) => origin.endsWith(suffix))) return true;
  // OG Plus drugs-lookup Chrome extension (src/routes/drugs.js) calls this
  // API directly from its content-script context, so the response needs a
  // matching Access-Control-Allow-Origin or the browser blocks it client-side
  // even on a 200. Safe to allow broadly: `chrome-extension://` is a scheme
  // only the browser itself assigns to an installed extension's own origin —
  // no ordinary website can present it, so this doesn't open the API to
  // arbitrary web pages. The actual gate is the endpoint's own API-key check.
  if (origin.startsWith('chrome-extension://')) return true;
  return false;
}

const resolveTenant = require('./middleware/resolveTenant');
const requireModule = require('./middleware/requireModule');
const { requireAuth } = require('./utils/auth');
const { moduleVariant } = require('./utils/moduleVariantDispatch');

const companiesRoutes = require('./routes/companies');
const masteradminRoutes = require('./routes/masteradmin');
const masteradminGroupsRoutes = require('./routes/masteradminGroups');
const masteradminZohoRoutes = require('./routes/masteradminZoho');
const masteradminAzureCostsRoutes = require('./routes/masteradminAzureCosts');
const zohoRoutes = require('./routes/zoho');
const usersRoutes = require('./routes/users');
const tenantSsoRoutes = require('./routes/tenantSso');
const dashboardRoutes = require('./routes/dashboard');
const projectsRoutes = require('./routes/projects');
const bugsRoutes = require('./routes/bugs');
const sprintsRoutes = require('./routes/sprints');
const storiesRoutes = require('./routes/stories');
const testCasesRoutes = require('./routes/testCases');
const subTicketsRoutes = require('./routes/sub_tickets');
const rolesRoutes = require('./routes/roles');
const attendanceRoutes = require('./routes/attendance');
const messagingRoutes = require('./routes/messaging');
const accountingRoutes = require('./routes/accounting');
const hrRoutes = require('./routes/hr');
const crmRoutes = require('./routes/crm');
const inventoryRoutes = require('./routes/inventory');
const manufacturingRoutes = require('./routes/manufacturing');
const salesRoutes = require('./routes/sales');
const uploadRoutes = require('./routes/upload');
const { tenantAidaRouter, masterAdminAidaRouter, reportIssueApprovalRouter, connectorCallbackRouter, flowWebhookRouter } = require('./routes/aida');
const whatsappRoutes = require('./routes/whatsapp');
const aidaJobRunner = require('./aida/jobs/jobRunner');
const to_do_listRoutes = require('./routes/to_do_list');
const tokenRoutes = require('./routes/token');
const notesRoutes = require('./routes/notes');
const birthdayRoutes = require('./routes/birthday');
const sitaraRoutes = require('./routes/sitara');
const drugsRoutes = require('./routes/drugs');
const { drugsLookupRateLimit } = require('./middleware/drugsLookupRateLimit');
const mcpOauthRoutes = require('./routes/mcpOauth');
const mcpServerRoutes = require('./routes/mcpServer');
const mcpMasterAdminOauthRoutes = require('./routes/mcpMasterAdminOauth');
const mcpMasterAdminServerRoutes = require('./routes/mcpMasterAdminServer');
const { requireMasterAdminAidaAuth } = require('./aida/auth');
const { buildOAuthProtectedResourceMetadata } = require('@modelcontextprotocol/server');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
  },
});

// AIDA roadmap item 21 — Azure App Service sits in front of this app as a
// single reverse-proxy hop, so `req.ip`/`req.ips` need this to resolve the
// real client IP from X-Forwarded-For instead of the proxy's own address.
// Required for the rate limiter below to key per-real-client rather than
// per-proxy, and is the prerequisite item 19's IP allowlist builds on.
app.set('trust proxy', 1);

app.use(helmet());
app.use(cors({ origin: (origin, callback) => callback(null, isAllowedOrigin(origin)) }));
// Cajo ROI calculator (cajo-roi.html). Registered BEFORE the global JSON
// parser below because /send carries a base64 PDF that can exceed its 5 MB
// limit — this route gets its own 10 MB parser instead. onlyRoiTenant
// 404s every slug except ROI_TENANT_SLUG before any DB connection is opened.
// Uses its own stand-password token, not OG Track login — see routes/roi.js.
{
  const { router: roiRoutes, onlyRoiTenant } = require('./routes/roi');
  app.use('/api/:slug/roi', onlyRoiTenant, express.json({ limit: '10mb' }), resolveTenant, roiRoutes);
}

// `verify` stashes the raw request bytes on req.rawBody alongside the parsed
// req.body — needed by routes/whatsapp.js to check Meta's X-Hub-Signature-256
// header (HMAC is computed over the exact raw bytes, not the re-serialized
// JSON, which can differ in whitespace/key order). No effect on any other route.
app.use(express.json({ limit: '5mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

// Make io available to every route via req.io.
app.use((req, _res, next) => { req.io = io; next(); });

// AIDA's background job runner needs the same io instance to push job status
// updates into a client's room asynchronously (a job can finish long after
// its originating POST /aida/chat request has already returned).
aidaJobRunner.start(io);

// AIDA roadmap item 3 — watches the shared mailbox for mail addressed to a
// watched recipient, summarizes it to WhatsApp, and escalates genuinely
// urgent ones with a Twilio call. No-op (logs once and returns) if
// Microsoft Graph credentials aren't configured on this server yet.
require('./aida/emailMonitor').start();
require('./sitaraRazorpayScheduler').start();

// Weekly Sitara Razorpay-vs-orders reconciliation email (thomas@ogplus.in,
// cc pushpa@ogplus.in) — automates the manual pull-and-match done 2026-10-19.
require('./sitaraWeeklyReconciliation').start();
require('./sitaraMonthlyReconciliation').start();
require('./aida/flows/flowRunner').start();

// Daily birthday-announcement email, every active company — whenever a
// user's registered date_of_birth matches today, every active user in that
// same company gets an email about it. No-op if ACS email isn't configured.
require('./birthdayEmailNotifier').start();

// ── Socket.io: per-tenant rooms ──────────────────────────────────────────────
// Every client joins a room named after its company slug. All real-time
// emits in the routes target io.to(slug), so OGTrack events never reach Cajo
// browsers and vice versa — the same isolation the databases have, applied to
// the websocket layer.
io.on('connection', (socket) => {
  socket.on('join', (slug) => {
    if (slug) socket.join(slug);
  });
});

// ── Health check ─────────────────────────────────────────────────────────────
app.get('/health', async (_req, res) => {
  try {
    await coreDb.raw('SELECT 1 AS ok');
    res.json({ status: 'ok', core: 'connected' });
  } catch (e) {
    res.status(500).json({ status: 'error', error: e.message });
  }
});

// ── Platform-level (masteradmin) routes — operate on OGCore, NOT tenant-scoped ─
app.use('/api/companies', companiesRoutes);
app.use('/api/masteradmin', masteradminRoutes);
app.use('/api/masteradmin/groups', masteradminGroupsRoutes);
app.use('/api/masteradmin/zoho', masteradminZohoRoutes);
app.use('/api/masteradmin/azure-costs', masteradminAzureCostsRoutes);
// AIDA for master admin (domain.com/master-admin/aida) — cross-company tools only.
app.use('/api/masteradmin/aida', masterAdminAidaRouter);
// WhatsApp Business Cloud API bridge to AIDA's master-admin context — see
// routes/whatsapp.js. No-ops (200 with nothing done) until fully configured.
app.use('/api/whatsapp', whatsappRoutes);

// ── Tenant-scoped routes — every path carries the :slug segment ───────────────
// resolveTenant runs first (attaches req.db + req.company), then each module's
// router. Attendance is additionally gated behind requireModule('attendance').
app.use('/api/:slug/users', resolveTenant, usersRoutes);
// Executive Overview KPI drill-down — spans attendance/HR/projects/
// sub_tickets, each gated per-kpiKey inside dashboardRoutes itself rather
// than one blanket requireModule here (see routes/dashboard.js).
app.use('/api/:slug/dashboard', resolveTenant, dashboardRoutes);
app.use('/api/:slug/projects', resolveTenant, requireModule('projects'), moduleVariant('projects', projectsRoutes));
app.use('/api/:slug/bugs', resolveTenant, requireModule('bugs'), moduleVariant('bugs', bugsRoutes));
app.use('/api/:slug/sprints', resolveTenant, requireModule('sprints'), moduleVariant('sprints', sprintsRoutes));
app.use('/api/:slug/stories', resolveTenant, requireModule('sprints'), moduleVariant('stories', storiesRoutes));
// Test Cases — GET is open to any authenticated tenant user; POST/PATCH/DELETE
// are further gated to the 'tester' role inside testCasesRoutes via requireRole.
app.use('/api/:slug/test-cases', resolveTenant, requireModule('test_cases'), requireAuth, moduleVariant('test_cases', testCasesRoutes));
app.use('/api/:slug/sub-tickets', resolveTenant, requireModule('sub_tickets'), moduleVariant('sub_tickets', subTicketsRoutes));
app.use('/api/:slug/roles', resolveTenant, rolesRoutes);
app.use('/api/:slug/attendance', resolveTenant, requireModule('attendance'), moduleVariant('attendance', attendanceRoutes));
app.use('/api/:slug/conversations', resolveTenant, requireModule('messages'), moduleVariant('conversations', messagingRoutes));
// Accounting suite (clients, time-entries, eod-reports, eod-routes) — any
// accounting-related module checkbox unlocks it (a company can enable Timer
// and EOD Reports without Clients, e.g. Cajo, and still needs those routes).
app.use('/api/:slug/acc', resolveTenant, requireModule(['acc_clients', 'acc_timer', 'acc_eod']), accountingRoutes);
// HR suite (jobs, candidates, interviews) — any HR-related module checkbox unlocks it.
app.use('/api/:slug/hr', resolveTenant, requireModule(['hr_dashboard','hr_jobs','hr_candidates','hr_interviews']), hrRoutes);
// Zoho Books (AIDA roadmap item 5) — its OWN dedicated module, same pattern
// as Sitara's own module suite rather than being folded into generic
// sales/crm — gated behind 'zoho_books' like any other module, on top of
// the existing role check (accounts_manager/superadmin) inside zohoRoutes
// and whether master admin has actually linked this company to a connection.
app.use('/api/:slug/zoho', resolveTenant, requireModule('zoho_books'), moduleVariant('zoho', zohoRoutes));
// Sales / CRM funnel (leads, prospects, customers, sales log) — gated by crm.
app.use('/api/:slug/crm', resolveTenant, requireModule('crm'), moduleVariant('crm', crmRoutes));
// Inventory (vendors, items, purchases) — gated by inventory.
app.use('/api/:slug/inventory', resolveTenant, requireModule('inventory'), moduleVariant('inventory', inventoryRoutes));
// Manufacturing (BOMs, assemblies) — gated by manufacturing. Its tables have
// FKs into inventory's tables, so masteradmin.html enforces that a company
// can't have manufacturing without inventory also being enabled.
app.use('/api/:slug/manufacturing', resolveTenant, requireModule('manufacturing'), moduleVariant('manufacturing', manufacturingRoutes));
app.use('/api/:slug/sales', resolveTenant, requireModule('sales'), moduleVariant('sales', salesRoutes));
app.use('/api/:slug/upload', resolveTenant, uploadRoutes);
// AIDA — the AI orchestration layer (domain.com/<slug>/aida in the frontend).
// Not gated by requireModule: it's not a module, it's a layer over every
// module. Each individual tool self-gates against req.company.enabled_modules.
app.use('/api/:slug/aida', resolveTenant, tenantAidaRouter);
// Separate from tenantAidaRouter/masterAdminAidaRouter above — this ONE
// endpoint pair accepts EITHER a tenant token (this company's manager/
// developer/tester only) OR a master-admin token, via its own combined
// auth middleware (see requireReportIssueApprover in routes/aida.js), so it
// isn't mounted behind either router's single fixed requireAuth.
app.use('/api/:slug/aida/report-issue-jobs', reportIssueApprovalRouter);
// Per-user OAuth connectors' shared callback (Google Drive/GitHub/Notion/
// Slack) — ONE fixed URL regardless of slug/masteradmin, not mounted under
// either /api/:slug or /api/masteradmin: see connectorCallbackRouter's own
// doc comment in routes/aida.js for why.
app.use('/api/aida/connectors', connectorCallbackRouter);
// AIDA roadmap item 18 Phase 2 — tenant-user Microsoft SSO's shared callback,
// same "one fixed URL, not slug-scoped" reasoning as connectorCallbackRouter
// above (the company slug rides in the signed `state` param instead — see
// routes/tenantSso.js's own doc comment).
app.use('/api/tenant-sso', tenantSsoRoutes);
// AIDA Flows' webhook trigger — one flow-specific secret URL per webhook-
// type flow, not behind masteradmin auth (see flowWebhookRouter's own doc
// comment in routes/aida.js).
app.use('/api/aida/flows-webhook', flowWebhookRouter);
app.use('/api/:slug/to_do_list', resolveTenant, requireModule('to_do_list'), moduleVariant('to_do_list', to_do_listRoutes));
app.use('/api/:slug/token', resolveTenant, requireModule('token'), moduleVariant('token', tokenRoutes));
app.use('/api/:slug/notes', resolveTenant, requireModule('notes'), moduleVariant('notes', notesRoutes));
app.use('/api/:slug/birthday', resolveTenant, requireModule('birthday'), moduleVariant('birthday', birthdayRoutes));
// Sitara Bespoke module bundle (dashboard, people, stocks, orders) — any of
// its 4 module keys unlocks the whole route file, same pattern as acc/hr above.
app.use('/api/:slug/sitara', resolveTenant, requireModule(['sitara_dashboard', 'sitara_people', 'sitara_stocks', 'sitara_orders']), sitaraRoutes);
// Drug Assist drug-lookup API (src/routes/drugs.js) — public, no login,
// backs a Chrome extension and partner embed widgets. Gated like any other
// module via requireModule('drug_assist'); the browser/widget-facing routes
// additionally gate each request behind their own shared API key, checked
// inside the router, not requireAuth/JWT.
app.use('/api/:slug/drugs', resolveTenant, requireModule('drug_assist'), drugsLookupRateLimit, moduleVariant('drugs', drugsRoutes));

// MCP connector ("Bring-Your-Own-Claude") — gated via requireModule
// ('mcp_connector') like any other module. The OAuth authorization-server
// surface (/oauth/*) is mounted WITHOUT requireAuth at this level — it
// issues the very tokens requireAuth later verifies, and checks the module
// gate itself (see mcpOauth.js) so it can return a clear "not enabled"
// error before a user even reaches the login form. The MCP resource server
// (/mcp) DOES sit behind the unmodified requireAuth — its bearer token is a
// real issueToken() output, so no new verification code runs here at all.

// Master-admin/group-admin variant — no tenant slug to resolve (a master
// admin isn't scoped to one company's database), so these mount at a fixed
// path instead of /api/:slug/... . See mcpMasterAdminOauth.js's own doc
// comment for how this differs from the tenant connector below. Registered
// BEFORE the /api/:slug/... mounts below — Express tries routers in
// registration order, and /api/:slug/oauth would otherwise match
// "masteradmin" as if it were a company slug, 404-ing via resolveTenant
// before this fixed-path router ever got a chance to run.
app.use('/api/masteradmin/oauth', mcpMasterAdminOauthRoutes);
app.use('/api/masteradmin/mcp', requireMasterAdminAidaAuth, mcpMasterAdminServerRoutes);

app.use('/api/:slug/oauth', resolveTenant, mcpOauthRoutes);
app.use('/api/:slug/mcp', resolveTenant, requireModule('mcp_connector'), requireAuth, mcpServerRoutes);

// Discovery documents for the master-admin connector — registered BEFORE
// the generic /api/:slug/... discovery routes below, since Express tries
// routes in registration order and /api/:slug would otherwise match
// "masteradmin" as if it were a company slug (and 404 via resolveTenant,
// since no company is actually named that).
const masterAdminOauthIssuer = `${config.app.publicBaseUrl}/api/masteradmin`;
const masterAdminOauthMetadata = {
  issuer: masterAdminOauthIssuer,
  authorization_endpoint: `${masterAdminOauthIssuer}/oauth/authorize`,
  token_endpoint: `${masterAdminOauthIssuer}/oauth/token`,
  registration_endpoint: `${masterAdminOauthIssuer}/oauth/register`,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  scopes_supported: ['aida_tools'],
};
app.get('/.well-known/oauth-protected-resource/api/masteradmin/mcp', (req, res) => {
  try {
    const metadata = buildOAuthProtectedResourceMetadata({
      resourceServerUrl: new URL(`${masterAdminOauthIssuer}/mcp`),
      oauthMetadata: masterAdminOauthMetadata,
      scopesSupported: ['aida_tools'],
      resourceName: 'OG Track — Master Admin',
    });
    res.json(metadata);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/.well-known/oauth-authorization-server/api/masteradmin', (req, res) => {
  res.json(masterAdminOauthMetadata);
});

// OAuth discovery documents for the MCP connector above — per-tenant since
// each company's MCP endpoint is its own OAuth "resource"/issuer (mirrors
// every other route's /api/:slug/... convention; resolveTenant gives a free
// 404/403 on a bad/suspended slug, same as everywhere else). Public, no auth
// — these must be fetchable before any token exists.
function mcpOauthMetadataFor(slug) {
  const issuer = `${config.app.publicBaseUrl}/api/${slug}`;
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['aida_tools'],
  };
}
app.get('/.well-known/oauth-protected-resource/api/:slug/mcp', resolveTenant, (req, res) => {
  try {
    const metadata = buildOAuthProtectedResourceMetadata({
      resourceServerUrl: new URL(`${config.app.publicBaseUrl}/api/${req.company.slug}/mcp`),
      oauthMetadata: mcpOauthMetadataFor(req.company.slug),
      scopesSupported: ['aida_tools'],
      resourceName: `OG Track — ${req.company.name}`,
    });
    res.json(metadata);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/.well-known/oauth-authorization-server/api/:slug', resolveTenant, (req, res) => {
  res.json(mcpOauthMetadataFor(req.company.slug));
});

// Serve uploaded files (written by the upload route) as static assets.
app.use('/uploads', express.static(require('path').join(__dirname, '..', 'public', 'uploads')));

// Pre-generated AIDA filler audio (src/aida/voice/fillerPhrases.js's
// FILLERS_BY_CATEGORY, synthesized once via the generation script — see
// docs/FRONTEND_PROMPTS.md prompt 7) — static, non-tenant, non-sensitive
// audio clips, so no auth/resolveTenant gate like the rest of the API.
// The frontend fetches manifest.json once, caches the files locally, and
// plays one INSTANTLY (no server round trip) the moment the user finishes
// speaking/typing, rather than waiting on the existing socket-emitted
// filler (which still exists as the server-side fallback/general case).
// maxAge: without it express.static defaults to Cache-Control: max-age=0,
// which forces the browser to revalidate (a real network round trip, even
// if it comes back 304) on every fetch — defeating "instant, no server
// round trip" for exactly the files this exists to make instant. These are
// static, content-fixed files regenerated only by
// scripts/generate-aida-fillers.js, never mutated in place, so caching them
// hard for a year is safe.
app.use('/aida-fillers', express.static(require('path').join(__dirname, '..', 'public', 'aida-fillers'), {
  maxAge: '365d',
  immutable: true,
}));

// drugassist-widget.js + logo.png (the embeddable snippet partner websites
// load) — static, non-tenant, non-sensitive, so no auth/resolveTenant gate,
// same reasoning as /aida-fillers above. Drop the two files directly into
// public/widget/ to serve them at https://<backend host>/widget/<file>; a
// short maxAge (not immutable) since, unlike the fillers, this file can be
// updated/re-deployed without a filename change.
app.use('/widget', express.static(require('path').join(__dirname, '..', 'public', 'widget'), {
  maxAge: '1h',
  // Same helmet() CORP override as /list in drugs.js — a partner site loading
  // this script cross-origin would otherwise be silently blocked by the
  // browser despite no CORS restriction being in play.
  setHeaders(res) {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  },
}));

// ── Fallback error handler ────────────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(err.statusCode || 500).json({ error: err.message || 'Internal server error' });
});

server.listen(config.app.port, () => {
  console.log(`OGTrack backend listening on :${config.app.port}`);
  console.log(`Core DB: ${config.sql.coreDatabase} @ ${config.sql.server}`);
});
