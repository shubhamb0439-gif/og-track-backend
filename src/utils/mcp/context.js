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

module.exports = { buildMcpTenantContext };
