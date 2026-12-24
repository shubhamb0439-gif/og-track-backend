/**
 * Builds the same AidaContext shape src/aida/contextBuilder.js's
 * buildTenantContext does, from an MCP request instead of an AIDA chat
 * request — so toolRegistry.listAvailableTools/executeTool work completely
 * unmodified: this module doesn't re-implement permissions, module gating,
 * or data access, it just hands the real request's own identity through in
 * the shape those two functions already expect.
 *
 * req.auth (userId, role) comes from the UNMODIFIED requireAuth middleware —
 * the MCP access token IS a real issueToken() output, so req.auth here is
 * indistinguishable from a normal browser session's. req.company comes from
 * the UNMODIFIED resolveTenant middleware.
 */
const { MASTERADMIN_SENTINEL_MODULE } = require('../../aida/contextBuilder');

function buildMcpTenantContext(req) {
  return {
    kind: 'tenant',
    tenantSlug: req.company.slug,
    companyId: req.company.id,
    companyName: req.company.name,
    userId: req.auth.userId,
    role: req.auth.role,
    enabledModules: req.company.enabled_modules || [],
    authHeader: req.headers.authorization,
    // MCP has no notion of "what screen is open" — unlike a chat request's
    // pageContext, there's no UI to report.
    currentPage: null,
    currentModule: null,
    currentRoute: null,
    activeEntity: null,
  };
}

/**
 * Same idea as buildMcpTenantContext, but for the master-admin MCP connector
 * (src/routes/mcpMasterAdminOauth.js + mcpMasterAdminServer.js) — mirrors
 * src/aida/contextBuilder.js's buildMasterAdminContext exactly, from an MCP
 * request instead of an AIDA chat request. req.admin comes from the
 * UNMODIFIED requireMasterAdminAidaAuth middleware (src/aida/auth.js) — the
 * MCP access token IS a real masteradmin-shaped issueToken() output, so
 * req.admin here is indistinguishable from a normal masteradmin session's.
 */
function buildMcpMasterAdminContext(req) {
  return {
    kind: 'masteradmin',
    tenantSlug: null,
    companyId: null,
    companyName: null,
    userId: req.admin.adminId,
    role: 'masteradmin',
    // A group admin's MCP session only ever resolves/sees their own group's
    // companies — see aida/tools/masteradminCrossTenant.js's groupId
    // scoping. super_admin (or a token minted before groups existed) is
    // unrestricted.
    adminRole: req.admin.adminRole || 'super_admin',
    groupId: req.admin.groupId || null,
    enabledModules: [MASTERADMIN_SENTINEL_MODULE],
    // Lets toolRegistry.js hide a tool specifically from the MCP connector
    // (hiddenFromMcp: true) while keeping it visible to AIDA's own in-house
    // master-admin chat (contextBuilder.js's buildMasterAdminContext never
    // sets this, so it stays falsy there).
    viaMcp: true,
    authHeader: req.headers.authorization,
    currentPage: null,
    currentModule: null,
    currentRoute: null,
    activeEntity: null,
  };
}

module.exports = { buildMcpTenantContext, buildMcpMasterAdminContext };
