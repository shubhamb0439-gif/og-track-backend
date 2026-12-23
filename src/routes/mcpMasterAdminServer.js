const express = require('express');
const { McpServer, fromJsonSchema } = require('@modelcontextprotocol/server');
const { NodeStreamableHTTPServerTransport } = require('@modelcontextprotocol/node');
const toolRegistry = require('../aida/toolRegistry');
const { registerAllTools } = require('../aida/tools');
const { buildMcpMasterAdminContext } = require('../utils/mcp/context');

// Idempotent (guarded internally) — safe regardless of whether routes/aida.js
// or routes/mcpServer.js has already done so elsewhere in the require graph.
registerAllTools();

const router = express.Router();

/**
 * The master-admin variant of src/routes/mcpServer.js — mounted at the
 * fixed path /api/masteradmin/mcp, behind requireMasterAdminAidaAuth
 * (server.js) — UNMODIFIED, same middleware AIDA's own master-admin chat
 * already uses. By the time a request reaches here, req.admin is exactly
 * what every other master-admin route gets.
 *
 * toolRegistry.listAvailableTools(context) with a masteradmin-kind context
 * naturally includes every masteradmin_<tool> cross-company wrapper
 * (src/aida/tools/masteradminCrossTenant.js) alongside masteradmin's own
 * tools — so this connector gets full cross-company query access with zero
 * new tool code, exactly like AIDA's own master-admin chat mode.
 *
 * Stateless per request, same reasoning as mcpServer.js: every tool call is
 * independently authenticated by its own bearer token.
 */
router.post('/', express.json(), async (req, res) => {
  try {
    const context = buildMcpMasterAdminContext(req);
    const server = new McpServer({ name: 'ogtrack-masteradmin', version: '1.0.0' });

    for (const tool of toolRegistry.listAvailableTools(context)) {
      let inputSchema;
      try {
        inputSchema = fromJsonSchema(tool.inputSchema || { type: 'object', properties: {} });
      } catch (e) {
        console.error(`[mcp-masteradmin] skipping tool "${tool.name}" — inputSchema conversion failed: ${e.message}`);
        continue;
      }
      server.registerTool(tool.name, {
        description: tool.description,
        inputSchema,
      }, async (args) => {
        const result = await toolRegistry.executeTool(tool.name, args, context);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      });
    }

    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('[mcp-masteradmin] request failed:', e);
    if (!res.headersSent) res.status(500).json({ error: e.message || 'MCP request failed' });
  }
});

module.exports = router;
